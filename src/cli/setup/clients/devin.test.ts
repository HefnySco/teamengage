/**
 * src/cli/setup/clients/devin.test.ts — the Devin CLI adapter end to
 * end through `te setup` (TE-0740).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a fresh setup writes the workspace
 * .devin/mcp_config.json entry, links the te-* skills and runs 'te
 * devin-scope --install --ws <name>' when the folder is a registered
 * workspace; an unrelated server survives; a repeat setup has no diff;
 * a failed check reports honestly; and removal undoes only what setup
 * installed. The user scope writes the XDG user file only on an
 * explicit --scope user. A fake 'te' on the resolved command path
 * records the commands setup runs — the effective command line is
 * asserted, not just file creation. Every fixture home is a fresh tmp
 * dir — never the real one; XDG_CONFIG_HOME is held unset so the user
 * file resolves under the fixture home.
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

/** 'tasks' names <ws> in this machine's ~/.teamengage/workspaces.yaml */
function seedWorkspace(home: string, ws: string, name = "tasks"): void {
  seedFile(
    home,
    join(".teamengage", "workspaces.yaml"),
    `workspaces:\n  ${name}:\n    root: ${ws}\n`,
  );
}

/**
 * A stand-in 'te': executable, logs every invocation's arguments into
 * calls.log next to itself — apply runs 'te devin-scope --install …'
 * through the real shell, so the effective command line is asserted.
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

const WS_CFG = join(".devin", "mcp_config.json");
const WS_SKILLS = join(".devin", "skills");
const WS_SCOPE = join(".devin", "config.local.json");
const USER_CFG = join(".config", "devin", "mcp_config.json");
const USER_SKILLS = join(".config", "devin", "skills");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent devin — workspace scope (the default)", () => {
  it("a new setup writes the project entry, links the skills and installs the write scope", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedWorkspace(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "devin", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    expect(text).toContain("new session");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into the workspace .devin/skills dir
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(repoSkillsDir(), "te-work"));

    // the scope install ran through the resolved command, naming the registry key
    expect(callLog(te)).toEqual(["devin-scope --install --ws tasks"]);

    // the user file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
    expect(existsSync(join(home, USER_SKILLS))).toBe(false);
  });

  it("an unregistered folder gets the scope as a manual step, not a command", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("te devin-scope --install");
    // no command ran — the scope step is the user's
    expect(callLog(te)).toEqual([]);
  });

  it("keeps an existing unrelated server and merges the entry", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedWorkspace(home, ws);
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage.command).toBe(te);
  });

  it("a repeat setup reports no diff — same entry, same links", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedWorkspace(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("already set");
    expect(text).toContain("already linked");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: fakeTe(home) };
    const run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills and scope separately", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedWorkspace(home, ws);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    expect(text).toContain("runnable");
    expect(text).toContain("skills:");
    // the fake te ran the install command but wrote no scope file — the check reads the file
    expect(text).toContain("write scope: not installed");
    expect(text).toContain("automation: not installed");
    expect(text).toContain("brief");

    // a scope file with a managed rule reports installed — proof from the file itself
    seedFile(ws, WS_SCOPE, JSON.stringify({ permissions: { allow: ["Write(/tmp/x)"] } }));
    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--check"], undefined, run.d)).toBe(0);
    expect(run.lines.join("\n")).toContain("write scope: installed");
  });

  it("removal undoes the entry and the links and names the scope undo step", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedWorkspace(home, ws);
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "devin", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "devin", "--uninstall", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    expect(existsSync(join(ws, WS_SKILLS, "te-work"))).toBe(false);
    // the scope install is a command — removal cannot undo it, so it is named as a manual step
    expect(run.lines.join("\n")).toContain("undo");
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent devin — user scope (the XDG file)", () => {
  it("writes ~/.config/devin/mcp_config.json and links user skills only on --scope user", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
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
    // global skills land under ~/.config/devin/skills
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects the user config marker", () => {
    const adapter = devinAdapter({ pathDirs: [] });

    const { home: empty } = tmpHome();
    expect(adapter.detect({ home: empty }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, USER_CFG);
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.map((h) => h.where).join(" ")).toContain("mcp_config.json");
  });

  it("the plan pins the coder profile and names the committed project file", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = devinAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "workspace");
    expect(plan.server.transport).toBe("stdio");
    if (plan.server.transport === "stdio") {
      expect(plan.server.args).toContain("mcp");
      expect(plan.server.args).toContain("--profile");
      expect(plan.server.args).toContain("coder");
    }
    expect(plan.userActions.join(" ")).toContain("--profile coder");
    expect(plan.userActions.join(" ")).toContain("mcp_config.local.json");
  });
});
