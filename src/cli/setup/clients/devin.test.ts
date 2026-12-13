/**
 * src/cli/setup/clients/devin.test.ts — the Devin CLI adapter end to
 * end through `te setup` (TE-0740).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a new setup writes the workspace
 * .devin/mcp_config.json entry, links the te-* skills into
 * .devin/skills and runs 'te devin-scope --install --ws <name>' for a
 * registered workspace; an unrelated server survives, a repeat setup
 * has no diff, a failed check reports honestly, and removal undoes
 * only what setup installed. The scope command's argv is captured by a
 * fake 'te' script — the effective command and arguments are checked,
 * not just file creation. Every fixture home is a fresh tmp dir —
 * never the real one, never user data.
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
import { devinAdapter } from "./devin.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-devin-"));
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

/** register the fixture workspace under the fixture home — the scope grant needs its name */
function seedRegistry(home: string, ws: string, name = "testws"): void {
  seedFile(
    home,
    join(".teamengage", "workspaces.yaml"),
    `workspaces:\n  ${name}:\n    root: ${ws}\n`,
  );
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

const WS_CFG = join(".devin", "mcp_config.json");
const WS_CFG_LOCAL = join(".devin", "mcp_config.local.json");
const USER_CFG = join(".config", "devin", "mcp_config.json");
const WS_SKILLS = join(".devin", "skills");
const USER_SKILLS = join(".config", "devin", "skills");
const SCOPE_FILE = join(".devin", "config.local.json");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent devin — workspace scope (the default)", () => {
  it("a new setup writes the project entry, links the skills and grants the scope", async () => {
    const { home, ws } = tmpHome();
    const { te, log } = seedTe(home);
    seedRegistry(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "devin", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    // the client owns its reload — named outright in the plan
    expect(text).toContain("new session");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into the project .devin/skills dir
    const skillsDir = repoSkillsDir();
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));

    // the scope grant ran through the resolved te — the argv itself is checked
    expect(readFileSync(log, "utf8")).toContain("devin-scope --install --ws testws");

    // the user-scope file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });

  it("an unregistered workspace keeps the grant a named manual step", async () => {
    const { home, ws } = tmpHome();
    const { te, log } = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    expect(text).toContain("te devin-scope --install --ws <workspace>");
    // no grant ran — nothing was logged
    expect(existsSync(log)).toBe(false);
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
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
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
    seedRegistry(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    expect(text).toContain("already set");
    expect(text).toContain("already linked");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills, scope and automation separately", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    seedRegistry(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    // the stored command line is reported — the effective command and arguments
    expect(text).toContain(`${te} mcp --profile coder`);
    // skills, scope and automation are their own facts — not read off the file
    expect(text).toContain("skills:");
    expect(text).toContain("linked");
    expect(text).toContain("scope: not installed");
    expect(text).toContain("automation: proven");
    // inside-the-client proof stays a manual step
    expect(text).toContain("brief");
  });

  it("the check names a present scope grant and honors the gitignored local override", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    seedFile(ws, SCOPE_FILE, '{ "permissions": { "allow": [] } }\n');
    // a personal entry in .devin/mcp_config.local.json wins over the shared file
    seedFile(
      ws,
      WS_CFG_LOCAL,
      JSON.stringify({ mcpServers: { teamengage: { command: te, args: ["mcp", "--profile", "coder"] } } }) +
        "\n",
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    expect(text).toContain(WS_CFG_LOCAL);
    expect(text).toContain("scope: .devin/config.local.json present");
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);

    // point the stored entry at a missing command — the check must say so
    const file = join(ws, WS_CFG);
    const cfg = JSON.parse(readFileSync(file, "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    cfg.mcpServers.teamengage.command = "/fixture/missing-te";
    writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");

    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal undoes the entry and the links and keeps the unrelated server and comments", async () => {
    const { home, ws } = tmpHome();
    const { te } = seedTe(home);
    seedRegistry(home, ws);
    seedFile(
      ws,
      WS_CFG,
      ["// keep me", '{ "mcpServers": { "other": { "command": "other-tool" } } }', ""].join(
        "\n",
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    // the scope grant cannot be undone automatically — its removal is a
    // named manual step, so the result stays user_action_required
    expect(
      await setupCmd(["--agent", "devin", "--uninstall", "--yes"], undefined, run.d),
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
    // the scope grant is a permissions file — removal names its undo
    expect(run.lines.join("\n")).toContain("te devin-scope --uninstall --ws testws");
    // the user-scope file is untouched
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent devin — user scope", () => {
  it("writes the user config and links global skills on --scope user — no scope grant", async () => {
    const { home, ws } = tmpHome();
    const { te, log } = seedTe(home);
    seedRegistry(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "devin", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // no scope grant at user scope — it belongs to a named workspace
    expect(existsSync(log)).toBe(false);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects its own markers and reports an empty home as absent", () => {
    const adapter = devinAdapter({ pathDirs: [] });

    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, USER_CFG);
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.some((h) => h.where.endsWith(USER_CFG))).toBe(true);
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = devinAdapter({ pathDirs: [] });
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
    const plan = devinAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
