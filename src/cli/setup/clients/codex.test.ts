/**
 * src/cli/setup/clients/codex.test.ts — the Codex adapter end to end
 * through `te setup` (TE-0742).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a new setup writes the
 * `[mcp_servers.teamengage]` table into the user config.toml (the
 * default scope) and links the te-* skills into .agents/skills,
 * unrelated tables and settings survive, a repeat setup has no diff,
 * a failed check reports honestly, and removal undoes only what setup
 * installed. The 'enabled = false' gate is checked as its own
 * finding — a present entry is not a connection while it is disabled.
 * Every fixture home is a fresh tmp dir — never the real one, never
 * user data.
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
import { codexAdapter } from "./codex.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-codex-"));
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

const CFG = join(".codex", "config.toml");
const SKILLS = join(".agents", "skills");

/** the entry as the TOML file holds it — command and args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const text = readFileSync(file, "utf8");
  const block = text.slice(text.indexOf("[mcp_servers.teamengage]"));
  const command = /command = "((?:[^"\\]|\\.)*)"/.exec(block)?.[1];
  const args = JSON.parse(/args = (\[[^\]]*\])/.exec(block)?.[1] ?? "[]") as string[];
  return { command: command ?? "", args };
}

describe("te setup --agent codex — user scope (the default)", () => {
  it("a new setup writes the user config.toml table and links the te-* skills", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "codex", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(home, CFG))).toBe(false);

    run.lines.length = 0;
    expect(await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    // the client owns the approval mode and the new session — named outright
    expect(text).toContain("new session");
    expect(text).toContain("codex mcp add");

    // the effective command and arguments — not just file creation
    const entry = writtenEntry(join(home, CFG));
    expect(entry).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    // setup never sets an approval mode — that is the user's own setting
    expect(readFileSync(join(home, CFG), "utf8")).not.toContain("approval");

    // the skills link into the user .agents/skills dir
    const skillsDir = repoSkillsDir();
    const link = join(home, SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));

    // the workspace file is untouched — nothing was selected for it
    expect(existsSync(join(ws, CFG))).toBe(false);
  });

  it("keeps unrelated settings and an existing server — only the one table merges", async () => {
    const { home, ws } = tmpHome();
    seedFile(home, CFG, 'model = "gpt-codex"\n\n[mcp_servers.other]\ncommand = "other-tool"\n');
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = readFileSync(join(home, CFG), "utf8");
    // every other setting and table survives — the merge touches [mcp_servers.teamengage] only
    expect(text).toContain('model = "gpt-codex"');
    expect(text).toContain("[mcp_servers.other]");
    expect(text).toContain('command = "other-tool"');
    expect(text).toContain("[mcp_servers.teamengage]");
    expect(text).toContain('command = "/fixture/te"');
  });

  it("a repeat setup reports no diff — same entry, same links", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(home, CFG), "utf8");

    run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("already set");
    expect(text).toContain("already linked");
    expect(readFileSync(join(home, CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills and automation separately", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    // the stored command line is reported — the effective command and arguments
    expect(text).toContain(`${te} mcp --profile coder`);
    // the linked skills are counted, and automation is its own unproven fact
    expect(text).toContain("skills:");
    expect(text).toContain("linked");
    expect(text).toContain("automation: unproven");
    // inside-the-client proof stays a manual step
    expect(text).toContain("brief");
  });

  it("an 'enabled = false' entry is reported as stopped — a present entry is not a connection", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d);

    // the user disables the server without deleting it
    const file = join(home, CFG);
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace("args = [", "enabled = false\nargs = ["),
    );

    run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("enabled = false");
    expect(text).toContain("user_action_required");
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/missing-te" };
    let run = deps(env);
    await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal undoes the entry and the links and keeps settings and the unrelated server", async () => {
    const { home, ws } = tmpHome();
    seedFile(home, CFG, 'model = "gpt-codex"\n\n[mcp_servers.other]\ncommand = "other-tool"\n');
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "codex", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "codex", "--uninstall", "--yes"], undefined, run.d)).toBe(0);
    const text = readFileSync(join(home, CFG), "utf8");
    expect(text).not.toContain("[mcp_servers.teamengage]");
    expect(text).toContain("[mcp_servers.other]");
    expect(text).toContain('model = "gpt-codex"');
    expect(existsSync(join(home, SKILLS, "te-work"))).toBe(false);
  });
});

describe("te setup --agent codex — workspace scope", () => {
  it("writes the project config.toml and names the trust step", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "codex", "--scope", "workspace", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const text = run.lines.join("\n");
    // the project file applies to trusted projects only — the client owns that step
    expect(text).toContain("trusted");

    expect(writtenEntry(join(ws, CFG))).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    // workspace skills land under .agents/skills in the project
    expect(lstatSync(join(ws, SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the user file is not written for a workspace scope
    expect(existsSync(join(home, CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects its own markers and reports an empty home as absent", () => {
    const adapter = codexAdapter({ pathDirs: [] });

    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, ".codex/config.toml");
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.some((h) => h.where.endsWith(join(".codex", "config.toml")))).toBe(true);
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = codexAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "user");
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
    const plan = codexAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
