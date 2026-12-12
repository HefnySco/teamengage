/**
 * src/cli/setup/clients/antigravity.test.ts — the Antigravity adapter
 * end to end through `te setup` (TE-0738).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a fresh setup writes the workspace
 * .agents/mcp_config.json entry and links the te-* skills, an unrelated
 * server survives, a repeat setup has no diff, a failed check reports
 * honestly, and removal undoes only what setup installed. The user
 * scope writes the shared ~/.gemini/config file only on an explicit
 * --scope user. Every fixture home is a fresh tmp dir — never the real
 * one, never user data.
 */

import { describe, it, expect, afterAll } from "vitest";
import {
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
import { antigravityAdapter } from "./antigravity.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-agy-"));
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

const WS_CFG = join(".agents", "mcp_config.json");
const USER_CFG = join(".gemini", "config", "mcp_config.json");
const WS_SKILLS = join(".agents", "skills");
const USER_SKILLS = join(".gemini", "config", "skills");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent antigravity — workspace scope (the default)", () => {
  it("a new setup writes the project mcp_config entry and links the te-* skills", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "antigravity", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(
      await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    expect(text).toContain("MCP Store refresh");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into the workspace .agents/skills dir
    const skillsDir = repoSkillsDir();
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));

    // the shared global file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
    expect(existsSync(join(home, USER_SKILLS))).toBe(false);
  });

  it("keeps an existing unrelated server and merges the entry", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage.command).toBe("/fixture/te");
  });

  it("a repeat setup reports no diff — same entry, same links", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(
      await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, run.d),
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
    expect(await setupCmd(["--agent", "antigravity", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured: entry runnable, skills counted, inside proof manual", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "antigravity", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    expect(text).toContain("runnable");
    expect(text).toContain("skills");
    expect(text).toContain("manual");
    // automation is reported separately — setup never installs it
    expect(text).toContain("automation: not installed");
  });

  it("removal undoes the entry and the links and keeps the unrelated server", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(
      await setupCmd(["--agent", "antigravity", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(0);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    expect(existsSync(join(ws, WS_SKILLS, "te-work"))).toBe(false);
    // the skills dir itself is left — only the links were setup's
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent antigravity — user scope (the shared file)", () => {
  it("writes the shared global config only on explicit --scope user and says so", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "antigravity", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const text = run.lines.join("\n");
    // the shared-file warning and the client's own command both appear
    expect(text).toContain("shared with the Antigravity CLI");
    expect(text).toContain("agy mcp add");

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    // global skills land under ~/.gemini/config/skills
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("distinguishes the IDE, the App and the CLI markers", () => {
    // an empty PATH view — command markers are the host's own, not the fixture's
    const adapter = antigravityAdapter({ pathDirs: [] });

    // CLI markers alone — the IDE install stays unproven
    const { home: cliHome } = tmpHome();
    seedFile(cliHome, ".gemini/antigravity-cli/settings.json");
    seedFile(cliHome, ".gemini/config/mcp_config.json");
    const cliOnly = adapter.detect({ home: cliHome });
    expect(cliOnly.host).toBe("partial");
    expect(cliOnly.ambiguous).toContain("unproven");

    // App and CLI markers together — could be two products
    const { home: appHome } = tmpHome();
    seedFile(appHome, ".gemini/antigravity/state.json");
    seedFile(appHome, ".gemini/antigravity-cli/settings.json");
    const app = adapter.detect({ home: appHome });
    expect(app.host).toBe("partial");
    expect(app.ambiguous).toContain("the IDE, the App and the CLI");

    // the IDE's own dirs prove the install
    const { home: ideHome } = tmpHome();
    seedFile(ideHome, ".gemini/antigravity-ide/state.json");
    seedFile(ideHome, ".config/Antigravity IDE/User/settings.json");
    const ide = adapter.detect({ home: ideHome });
    expect(ide.host).toBe("installed");
    expect(ide.ambiguous).toBeUndefined();

    // IDE and CLI roots together — could be two products
    const { home: bothHome } = tmpHome();
    seedFile(bothHome, ".gemini/antigravity-ide/state.json");
    seedFile(bothHome, ".gemini/antigravity-cli/settings.json");
    const both = adapter.detect({ home: bothHome });
    expect(both.host).toBe("installed");
    expect(both.ambiguous).toContain("the IDE, the App and the CLI");
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = antigravityAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "workspace");
    expect(plan.server.transport).toBe("stdio");
    if (plan.server.transport === "stdio") {
      expect(plan.server.args).toContain("mcp");
      expect(plan.server.args).toContain("--profile");
      expect(plan.server.args).toContain("coder");
    }
    expect(plan.userActions.join(" ")).toContain("--profile coder");
  });
});
