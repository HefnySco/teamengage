/**
 * src/cli/setup/clients/windsurf.test.ts — the Windsurf (Devin
 * Desktop) adapter end to end through `te setup` (TE-0740).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a new setup writes the workspace
 * .devin/mcp_config.json entry — the file shared with the Devin CLI —
 * and links the te-* skills into both generations' dirs
 * (.devin/skills and .windsurf/skills); an unrelated server survives,
 * a repeat setup has no diff, a failed check reports honestly, and
 * removal undoes only what setup installed. Setup never grants the
 * .devin/config.local.json permission scope for another client — the
 * plan must not carry it. Every fixture home is a fresh tmp dir —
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
import { windsurfAdapter } from "./windsurf.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-windsurf-"));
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

/** a 'te' stand-in on PATH — an executable file in a dir passed through pathDirs */
function seedTe(home: string): string {
  const te = seedFile(home, "bin/te", "#!/bin/sh\nexit 0\n");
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

const WS_CFG = join(".devin", "mcp_config.json");
const USER_CFG = join(".config", "devin", "mcp_config.json");
const LEGACY_CFG = join(".codeium", "windsurf", "mcp_config.json");
const WS_SKILLS = [join(".devin", "skills"), join(".windsurf", "skills")];
const USER_SKILLS = [join(".config", "devin", "skills"), join(".codeium", "windsurf", "skills")];

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent windsurf — workspace scope (the default)", () => {
  it("a new setup writes the shared entry and links both generations' skills dirs", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "windsurf", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(
      await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    // the client owns its reload — the Cascade MCP panel's refresh button
    expect(text).toContain("refresh");
    // the shared file is named — one entry serves Devin Local and legacy Cascade
    expect(text).toContain("shared with the Devin CLI");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into both generations' dirs
    const skillsDir = repoSkillsDir();
    for (const dir of WS_SKILLS) {
      const link = join(ws, dir, "te-work");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));
    }

    // no permission scope is granted — .devin/config.local.json stays Devin's own
    expect(existsSync(join(ws, join(".devin", "config.local.json")))).toBe(false);
    // the user-scope file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });

  it("a legacy Cascade config gets a manual note instead of a second write", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    seedFile(home, LEGACY_CFG);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "windsurf", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain(LEGACY_CFG);
    expect(text).toContain("pre-merge Cascade");
    // the legacy file itself is not rewritten
    expect(readFileSync(join(home, LEGACY_CFG), "utf8")).toBe("{}\n");
  });

  it("keeps an existing unrelated server and JSONC comments", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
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
      await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d),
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
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(
      await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d),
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
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and names automation unproven honestly", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    // the stored command line is reported — the effective command and arguments
    expect(text).toContain(`${te} mcp --profile coder`);
    // skills counted over both dirs; automation stays its own fact — unproven
    expect(text).toContain("skills:");
    expect(text).toContain("automation: unproven");
    // inside-the-client proof stays a manual step
    expect(text).toContain("brief");
  });

  it("the check also finds an entry in the legacy Cascade file", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    seedFile(
      home,
      LEGACY_CFG,
      JSON.stringify({
        mcpServers: { teamengage: { command: te, args: ["mcp", "--profile", "coder"] } },
      }) + "\n",
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    expect(text).toContain(LEGACY_CFG);
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);

    // point the stored entry at a missing command — the check must say so
    const file = join(ws, WS_CFG);
    const cfg = JSON.parse(readFileSync(file, "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    cfg.mcpServers.teamengage.command = "/fixture/missing-te";
    writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");

    run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal undoes the entry and every link and keeps the unrelated server and comments", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    seedFile(
      ws,
      WS_CFG,
      ["// keep me", '{ "mcpServers": { "other": { "command": "other-tool" } } }', ""].join(
        "\n",
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(
      await setupCmd(["--agent", "windsurf", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(0);
    const text = readFileSync(join(ws, WS_CFG), "utf8");
    expect(text).toContain("// keep me");
    const cfg = JSON.parse(text.replace(/\/\/[^\n]*/g, "")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    for (const dir of WS_SKILLS) {
      expect(existsSync(join(ws, dir, "te-work"))).toBe(false);
    }
    // the user-scope file is untouched
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent windsurf — user scope", () => {
  it("writes the shared user config and links both global skills dirs on --scope user", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "windsurf", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });
    for (const dir of USER_SKILLS) {
      expect(lstatSync(join(home, dir, "te-work")).isSymbolicLink()).toBe(true);
    }
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects its own markers and reports an empty home as absent", () => {
    const adapter = windsurfAdapter({ pathDirs: [] });

    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    const { home: installed } = tmpHome();
    // the shared devin config alone counts "partial" — a non-shared marker
    // (the legacy Cascade dir contents) is what proves the install
    seedFile(installed, USER_CFG);
    seedFile(installed, join(".codeium", "windsurf", "mcp_config.json"));
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.some((h) => h.where.endsWith(USER_CFG))).toBe(true);
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = windsurfAdapter({ pathDirs: [] });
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
    // no command change for another client's permission scope
    expect(plan.changes.every((c) => c.kind !== "command")).toBe(true);
  });

  it("a workspace plan without a workspace root becomes a manual step", () => {
    const { home } = tmpHome();
    const plan = windsurfAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
