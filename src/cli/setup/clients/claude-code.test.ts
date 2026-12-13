/**
 * src/cli/setup/clients/claude-code.test.ts — the Claude Code adapter
 * end to end through `te setup` (TE-0740).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a new setup writes the workspace
 * .mcp.json entry, links the te-* skills into .claude/skills and runs
 * 'te hooks --install' for the guard; an unrelated server survives, a
 * repeat setup has no diff, a failed check reports honestly, and
 * removal undoes only what setup installed. The hooks command's argv
 * is captured by a fake 'te' script — the effective command and
 * arguments are checked, not just file creation. Every fixture home is
 * a fresh tmp dir — never the real one, never user data.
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

/** a 'te' stand-in that records its argv — the effective command is asserted, not assumed */
function seedTe(home: string): { te: string; log: string } {
  const log = join(home, "bin", "te.log");
  const te = seedFile(home, "bin/te", `#!/bin/sh\necho "$@" >> '${log}'\n`);
  chmodSync(te, 0o755);
  return { te, log };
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
const WS_SKILLS = join(".claude", "skills");
const USER_SKILLS = join(".claude", "skills");
const HOOKS_CFG = join(".claude", "settings.json");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent claude-code — workspace scope (the default)", () => {
  it("a new setup writes the .mcp.json entry, links the skills and installs the guard hooks", async () => {
    const { home, ws } = tmpHome();
    const { te, log } = seedTe(home);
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
    // the client owns its reload — named outright in the plan
    expect(text).toContain("/mcp reconnect");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into the project .claude/skills dir
    const skillsDir = repoSkillsDir();
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));

    // the guard hooks ran through the resolved te — the argv itself is checked
    expect(readFileSync(log, "utf8")).toContain(
      `hooks --install --settings ${join(home, HOOKS_CFG)}`,
    );

    // the user-scope file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });

  it("keeps an existing unrelated server and JSONC comments", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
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
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(
      await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = readFileSync(join(ws, WS_CFG), "utf8");
    expect(text).toContain("// the team's shared MCP config");
    expect(text).toContain("// keep this comment");
    const cfg = JSON.parse(
      // strip comments for the assertion — the file itself keeps them
      text.replace(/\/\/[^\n]*/g, ""),
    ) as { mcpServers: Record<string, { command: string }> };
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage.command).toBe(te);
  });

  it("a repeat setup reports no diff — same entry, same links", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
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
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills, hooks and automation separately", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    // the stored command line is reported — the effective command and arguments
    expect(text).toContain(`${te} mcp --profile coder`);
    // skills, hooks and automation are their own facts — not read off the file
    expect(text).toContain("skills:");
    expect(text).toContain("linked");
    expect(text).toContain("guard hooks: not installed");
    expect(text).toContain("automation: proven");
    // inside-the-client proof stays a manual step
    expect(text).toContain("brief");
  });

  it("the check reports the guard hooks as installed once the settings carry them", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    seedFile(
      home,
      HOOKS_CFG,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Write|Edit", hooks: [{ type: "command", command: "te guard" }] },
          ],
        },
      }),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(0);
    expect(run.lines.join("\n")).toContain("guard hooks: installed");
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);

    // point the stored entry at a missing command — the check must say so
    const file = join(ws, WS_CFG);
    const cfg = JSON.parse(readFileSync(file, "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    cfg.mcpServers.teamengage.command = "/fixture/missing-te";
    writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");

    run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal undoes the entry and the links and keeps the unrelated server and comments", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    seedFile(
      ws,
      WS_CFG,
      ["// keep me", '{ "mcpServers": { "other": { "command": "other-tool" } } }', ""].join(
        "\n",
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    // the hooks command cannot be undone automatically — its removal is a
    // named manual step, so the result stays user_action_required
    expect(
      await setupCmd(["--agent", "claude-code", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(1);
    expect(run.lines.join("\n")).toContain("result: user_action_required");
    const text = readFileSync(join(ws, WS_CFG), "utf8");
    expect(text).toContain("// keep me");
    const cfg = JSON.parse(text.replace(/\/\/[^\n]*/g, "")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    expect(existsSync(join(ws, WS_SKILLS, "te-work"))).toBe(false);
    // the hooks are shared by every client — removal names their undo instead of dropping them
    expect(run.lines.join("\n")).toContain("te hooks --uninstall");
    // the user-scope file is untouched
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent claude-code — user scope", () => {
  it("writes the user ~/.claude.json entry and links global skills on --scope user", async () => {
    const { home, ws } = tmpHome();
    const { te, log } = seedTe(home);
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
    // other keys in the user config survive — the file is Claude's whole config
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the same guard hooks command — the hooks file is user-level in both scopes
    expect(readFileSync(log, "utf8")).toContain(
      `hooks --install --settings ${join(home, HOOKS_CFG)}`,
    );
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects its own markers and reports an empty home as absent", () => {
    const adapter = claudeCodeAdapter({ pathDirs: [] });

    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, join(".claude", "settings.json"));
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.some((h) => h.where.endsWith(join(".claude")))).toBe(true);
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = claudeCodeAdapter({ pathDirs: [] });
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
    // the hooks still land — through the same node fallback the server entry uses
    const hooks = plan.changes.find((c) => c.kind === "command");
    expect(hooks?.target).toContain("hooks --install --settings");
  });

  it("a workspace plan without a workspace root becomes a manual step", () => {
    const { home } = tmpHome();
    const plan = claudeCodeAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
