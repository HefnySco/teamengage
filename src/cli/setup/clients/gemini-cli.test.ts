/**
 * src/cli/setup/clients/gemini-cli.test.ts — the Gemini CLI adapter
 * end to end through `te setup` (TE-0741).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a new setup writes the workspace
 * .gemini/settings.json mcpServers entry and links the te-* skills,
 * unrelated settings and servers survive, a repeat setup has no diff,
 * a failed check reports honestly, and removal undoes only what setup
 * installed. The mcp.allowed/excluded gate is checked as its own
 * finding — a present entry is not a connection while the gate blocks
 * it. Every fixture home is a fresh tmp dir — never the real one,
 * never user data.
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
import { geminiCliAdapter } from "./gemini-cli.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-gemini-"));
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

const WS_CFG = join(".gemini", "settings.json");
const USER_CFG = join(".gemini", "settings.json");
const WS_SKILLS = join(".gemini", "skills");
const USER_SKILLS = join(".gemini", "skills");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[]; trust?: boolean } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[]; trust?: boolean } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent gemini-cli — workspace scope (the default)", () => {
  it("a new setup writes the project settings.json entry and links the te-* skills", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "gemini-cli", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    // the client owns the trust decision and the new session — named outright
    expect(text).toContain("untrusted");
    expect(text).toContain("new session");
    expect(text).toContain("gemini mcp add");

    // the effective command and arguments — not just file creation
    const entry = writtenEntry(join(ws, WS_CFG));
    expect(entry).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    // setup never sets the trust flag — that opt-in is the user's
    expect(entry.trust).toBeUndefined();

    // the skills link into the workspace .gemini/skills dir
    const skillsDir = repoSkillsDir();
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));

    // the user-scope file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });

  it("keeps unrelated settings and an existing server — only the one key merges", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify(
        {
          theme: "Default",
          vimMode: true,
          mcpServers: { other: { command: "other-tool" } },
        },
        null,
        2,
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      theme: string;
      vimMode: boolean;
      mcpServers: Record<string, { command: string }>;
    };
    // every other setting survives — the merge touches mcpServers.teamengage only
    expect(cfg.theme).toBe("Default");
    expect(cfg.vimMode).toBe(true);
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage.command).toBe("/fixture/te");
  });

  it("a repeat setup reports no diff — same entry, same links", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("already set");
    expect(text).toContain("already linked");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills and automation separately", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--check"], undefined, run.d)).toBe(0);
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

  it("an mcp.allowed gate blocks the server — the entry alone is not a connection", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d);

    // the user adds an allowed list that omits teamengage — the gate now blocks it
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as Record<string, unknown>;
    cfg.mcp = { allowed: ["other"] };
    writeFileSync(join(ws, WS_CFG), JSON.stringify(cfg, null, 2));

    run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("mcp.allowed does not list 'teamengage'");
    expect(text).toContain("user_action_required");
  });

  it("an mcp.excluded entry blocks the server the same way", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d);

    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as Record<string, unknown>;
    cfg.mcp = { excluded: ["teamengage"] };
    writeFileSync(join(ws, WS_CFG), JSON.stringify(cfg, null, 2));

    run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--check"], undefined, run.d)).toBe(1);
    expect(run.lines.join("\n")).toContain("mcp.excluded lists 'teamengage'");
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/missing-te" };
    let run = deps(env);
    await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "gemini-cli", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal undoes the entry and the links and keeps settings and the unrelated server", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify(
        { theme: "Default", mcpServers: { other: { command: "other-tool" } } },
        null,
        2,
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "gemini-cli", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(
      await setupCmd(["--agent", "gemini-cli", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(0);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      theme?: string;
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    expect(cfg.theme).toBe("Default");
    expect(existsSync(join(ws, WS_SKILLS, "te-work"))).toBe(false);
    // the user-scope file is untouched
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent gemini-cli — user scope", () => {
  it("writes the user settings and links global skills only on --scope user", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "gemini-cli", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const text = run.lines.join("\n");
    // the shared ~/.gemini/ tree is named — other products read a different file
    expect(text).toContain("shared ~/.gemini/ tree");
    expect(text).toContain("--scope user");

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    // global skills land under ~/.gemini/skills
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects its own markers and reports an empty home as absent", () => {
    const adapter = geminiCliAdapter({ pathDirs: [] });

    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, ".gemini/settings.json");
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.some((h) => h.where.endsWith(join(".gemini", "settings.json")))).toBe(true);
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = geminiCliAdapter({ pathDirs: [] });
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
    const plan = geminiCliAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
