/**
 * src/cli/setup/clients/windsurf.test.ts — the Windsurf adapter end to
 * end through `te setup` (TE-0740).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a fresh setup writes the workspace
 * .devin/mcp_config.json entry (the file Devin Local reads) and links
 * the te-* skills; an unrelated server survives; a repeat setup has no
 * diff; a failed check reports honestly; and removal undoes only what
 * setup installed. The user scope writes the Cortex-managed
 * ~/.config/devin/mcp_config.json — shared with the Devin CLI — only on
 * an explicit --scope user. Windsurf gets no Claude hook and no Devin
 * write scope — the plan never emits a command change. Every fixture
 * home is a fresh tmp dir — never the real one; XDG_CONFIG_HOME is
 * held unset so the user file resolves under the fixture home.
 */

import { describe, it, expect, afterAll, beforeAll } from "vitest";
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
  const home = mkdtempSync(join(tmpdir(), "te-setup-wind-"));
  const ws = join(home, "ws");
  mkdirSync(ws, { recursive: true });
  homes.push(home);
  return { home, ws };
}
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** the user file resolves under the fixture home only while XDG is unset */
let savedXdg: string | undefined;
beforeAll(() => {
  savedXdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
});
afterAll(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

function seedFile(base: string, rel: string, content = "{}\n"): string {
  const p = join(base, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/** an existing executable the entry can store — the resolved command must resolve for --check */
function fakeTe(home: string): string {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const te = join(bin, "te");
  writeFileSync(te, '#!/bin/sh\nexit 0\n');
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
const WS_SKILLS = join(".windsurf", "skills");
const USER_CFG = join(".config", "devin", "mcp_config.json");
const USER_SKILLS = join(".codeium", "windsurf", "skills");
const LEGACY_CFG = join(".codeium", "windsurf", "mcp_config.json");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent windsurf — workspace scope (the default)", () => {
  it("a new setup writes the Devin-file entry and links the skills — no commands run", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "windsurf", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    expect(text).toContain("Cascade MCP panel");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into the workspace .windsurf/skills dir
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(repoSkillsDir(), "te-work"));

    // no Claude hook, no Devin scope — the plan carries no command change
    expect(text).not.toContain("run:");
    // the user file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
    expect(existsSync(join(home, USER_SKILLS))).toBe(false);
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
    expect(await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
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
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    expect(text).toContain("already set");
    expect(text).toContain("already linked");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: fakeTe(home) };
    const run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(1);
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
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and counts the skills separately", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    expect(text).toContain("runnable");
    expect(text).toContain("skills:");
    // automation is reported separately — unproven for this client, never inferred
    expect(text).toContain("automation: unproven");
    expect(text).toContain("brief");
  });

  it("a legacy discovery file is named but never written", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedFile(home, LEGACY_CFG);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    expect(text).toContain("MCP discovery");
    // the discovery file keeps its content — setup wrote the Cortex file instead
    expect(readFileSync(join(home, LEGACY_CFG), "utf8")).toBe("{}\n");
    expect(writtenEntry(join(ws, WS_CFG)).command).toBe(te);
  });

  it("removal undoes the entry and the links and keeps the unrelated server", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "windsurf", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(
      await setupCmd(["--agent", "windsurf", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(0);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    expect(existsSync(join(ws, WS_SKILLS, "te-work"))).toBe(false);
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent windsurf — user scope (the shared file)", () => {
  it("writes the Cortex user config and says the Devin CLI shares it", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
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
    expect(text).toContain("shared with the Devin CLI");
    expect(text).toContain("devin mcp add");

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });
    // global skills land under ~/.codeium/windsurf/skills
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("reports the shared user file as unproven and the legacy root as installed", () => {
    const adapter = windsurfAdapter({ pathDirs: [] });

    const { home: empty } = tmpHome();
    expect(adapter.detect({ home: empty }).host).toBe("absent");

    // the Devin Desktop file is shared with the Devin CLI — it never proves Windsurf alone
    const { home: shared } = tmpHome();
    seedFile(shared, USER_CFG);
    const d = adapter.detect({ home: shared });
    expect(d.host).toBe("partial");
    expect(d.ambiguous).toContain("shared with the Devin CLI");

    // the legacy Cascade root is the editor's own marker
    const { home: installed } = tmpHome();
    seedFile(installed, LEGACY_CFG);
    expect(adapter.detect({ home: installed }).host).toBe("installed");
  });

  it("the plan pins the coder profile and carries no command change", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = windsurfAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "workspace");
    expect(plan.server.transport).toBe("stdio");
    if (plan.server.transport === "stdio") {
      expect(plan.server.args).toContain("mcp");
      expect(plan.server.args).toContain("--profile");
      expect(plan.server.args).toContain("coder");
    }
    expect(plan.userActions.join(" ")).toContain("--profile coder");
    // Windsurf owns its approval step — no command the adapter would run
    expect(plan.changes.some((c) => c.kind === "command")).toBe(false);
  });
});
