/**
 * src/cli/setup/clients/opencode.test.ts — the OpenCode adapter end
 * to end through `te setup` (TE-0742).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock. OpenCode's entry shape
 * ({type:"local", command:[…]} under mcp.servers) is not the generic
 * {command,args} the shared editors write, so the plan prefers the
 * client's own `opencode mcp add` — a fixture `opencode` executable
 * emulates it end to end: a new setup writes the project
 * opencode.json entry and links the te-* skills, an existing
 * unrelated server survives, a repeat setup has no diff, a failed
 * check reports honestly, and removal undoes the links while the
 * entry deletion stays the client's own step. The wrong-shape and
 * disabled entries get their own findings — a present file is not a
 * working connection. Every fixture home is a fresh tmp dir — never
 * the real one, never user data.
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
import { opencodeAdapter } from "./opencode.js";
import type { ClientAdapter, SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-opencode-"));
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
 * A fixture 'opencode' that emulates `mcp add`: it parses
 * `mcp add <name> [--global] -- <cmd> [args...]` and writes
 * {type:"local", command:[cmd, ...args]} under mcp.servers — the same
 * entry the real command writes. Project scope lands in
 * <cwd>/opencode.json (the add command cds to the root first);
 * --global lands in <home>/.config/opencode/opencode.json — the home
 * is derived from the binary's own fixture path, so no env is needed.
 */
const FAKE_OPENCODE = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
if (a[0] !== "mcp" || a[1] !== "add") process.exit(2);
const name = a[2];
let i = 3, global_ = false;
while (i < a.length && a[i] !== "--") { if (a[i] === "--global") global_ = true; ++i; }
if (a[i] !== "--") process.exit(2);
const cmd = a.slice(i + 1);
const home = path.dirname(path.dirname(process.argv[1]));
const file = global_
  ? path.join(home, ".config/opencode/opencode.json")
  : path.join(process.cwd(), "opencode.json");
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
cfg.mcp = cfg.mcp || {};
cfg.mcp.servers = cfg.mcp.servers || {};
cfg.mcp.servers[name] = { type: "local", command: cmd };
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\\n");
`;

function seedOpencode(home: string): string {
  const p = seedFile(home, "bin/opencode", FAKE_OPENCODE);
  chmodSync(p, 0o755);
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

/**
 * The adapter is injected through deps.adapters so its pathDirs seam
 * sees the fixture bin dir — the registry attach has no seam.
 */
function deps(env: SetupEnv, adapter: ClientAdapter, extra?: Partial<SetupDeps>) {
  const cap = capture();
  const d: SetupDeps = {
    env,
    pathDirs: [],
    interactive: false,
    out: cap.out,
    adapters: new Map([["opencode", adapter]]),
    ...extra,
  };
  return { d, lines: cap.lines };
}

const WS_CFG = "opencode.json";
const USER_CFG = join(".config", "opencode", "opencode.json");
const WS_SKILLS = join(".opencode", "skills");
const USER_SKILLS = join(".config", "opencode", "skills");

/** the entry as the file holds it — the OpenCode shape: type + command array */
function writtenEntry(file: string): { type: string; command: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcp: { servers: { teamengage: { type: string; command: string[] } } };
  };
  return cfg.mcp.servers.teamengage;
}

describe("te setup --agent opencode — workspace scope (the default)", () => {
  it("a new setup runs the client's own mcp add and links the te-* skills", async () => {
    const { home, ws } = tmpHome();
    const opencode = seedOpencode(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    const run = deps(env, adapter);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "opencode", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    // the effective command and arguments — the client's own add command, not a file paste
    expect(text).toContain(`cd '${ws}'`);
    expect(text).toContain(
      `'${opencode}' mcp add teamengage -- '/fixture/te' 'mcp' '--profile' 'coder'`,
    );
    // the client owns the new session and the removal step
    expect(text).toContain("new session");
    expect(text).toContain("no 'opencode mcp remove'");

    // the entry in OpenCode's own shape — verified, not just created
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      type: "local",
      command: ["/fixture/te", "mcp", "--profile", "coder"],
    });

    // the skills link into the project's .opencode/skills dir
    const skillsDir = repoSkillsDir();
    const link = join(ws, WS_SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(skillsDir, "te-work"));

    // the user-scope file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });

  it("keeps unrelated settings and an existing server — the client merges its own entry", async () => {
    const { home, ws } = tmpHome();
    seedOpencode(home);
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify(
        {
          theme: "opencode",
          mcp: { servers: { other: { type: "local", command: ["other-tool"] } } },
        },
        null,
        2,
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    const run = deps(env, adapter);
    expect(await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      theme: string;
      mcp: { servers: Record<string, { type: string; command: string[] }> };
    };
    // every other setting and server survives — the add touches mcp.servers.teamengage only
    expect(cfg.theme).toBe("opencode");
    expect(cfg.mcp.servers.other).toEqual({ type: "local", command: ["other-tool"] });
    expect(cfg.mcp.servers.teamengage.command).toEqual([
      "/fixture/te",
      "mcp",
      "--profile",
      "coder",
    ]);
  });

  it("a repeat setup reports the same command and lands an identical file", async () => {
    const { home, ws } = tmpHome();
    seedOpencode(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    let run = deps(env, adapter);
    await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env, adapter);
    expect(await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("mcp add teamengage");
    expect(text).toContain("already linked");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, opencodeAdapter({ pathDirs: [join(home, "bin")] }));
    expect(await setupCmd(["--agent", "opencode", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills and automation separately", async () => {
    const { home, ws } = tmpHome();
    seedOpencode(home);
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    let run = deps(env, adapter);
    await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d);

    run = deps(env, adapter);
    expect(await setupCmd(["--agent", "opencode", "--check"], undefined, run.d)).toBe(0);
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

  it("a disabled entry is reported as not connected", async () => {
    const { home, ws } = tmpHome();
    seedOpencode(home);
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    let run = deps(env, adapter);
    await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d);

    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcp: { servers: { teamengage: { disabled?: boolean } } };
    };
    cfg.mcp.servers.teamengage.disabled = true;
    writeFileSync(join(ws, WS_CFG), JSON.stringify(cfg, null, 2));

    run = deps(env, adapter);
    expect(await setupCmd(["--agent", "opencode", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("disabled");
    expect(text).toContain("user_action_required");
  });

  it("a v1-layout entry directly under 'mcp' gets its own finding", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcp: { teamengage: { type: "local", command: ["te", "mcp"] } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, opencodeAdapter({ pathDirs: [] }));
    expect(await setupCmd(["--agent", "opencode", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("v1-layout");
    expect(text).toContain("mcp.servers");
  });

  it("a generic-shaped {command,args} entry is named, not silently passed", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify(
        { mcp: { servers: { teamengage: { command: "te", args: ["mcp"] } } } },
        null,
        2,
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, opencodeAdapter({ pathDirs: [] }));
    expect(await setupCmd(["--agent", "opencode", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("generic {command,args} shape");
    expect(text).toContain("user_action_required");
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    seedOpencode(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/missing-te" };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    let run = deps(env, adapter);
    await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d);

    run = deps(env, adapter);
    expect(await setupCmd(["--agent", "opencode", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal unlinks the skills and names the entry deletion the client owns", async () => {
    const { home, ws } = tmpHome();
    seedOpencode(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const adapter = opencodeAdapter({ pathDirs: [join(home, "bin")] });
    let run = deps(env, adapter);
    await setupCmd(["--agent", "opencode", "--apply", "--yes"], undefined, run.d);

    run = deps(env, adapter);
    expect(await setupCmd(["--agent", "opencode", "--uninstall", "--yes"], undefined, run.d)).toBe(
      1,
    );
    const text = run.lines.join("\n");
    // the entry stays — OpenCode owns its removal: no 'opencode mcp remove'
    expect(text).toContain("no 'opencode mcp remove'");
    expect(writtenEntry(join(ws, WS_CFG)).command).toEqual([
      "/fixture/te",
      "mcp",
      "--profile",
      "coder",
    ]);
    // the links are undone — they were setup's own change
    expect(existsSync(join(ws, WS_SKILLS, "te-work"))).toBe(false);
  });
});

describe("te setup --agent opencode — user scope", () => {
  it("adds --global and writes the user config and global skills", async () => {
    const { home, ws } = tmpHome();
    const opencode = seedOpencode(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, opencodeAdapter({ pathDirs: [join(home, "bin")] }));
    expect(
      await setupCmd(
        ["--agent", "opencode", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain(
      `'${opencode}' mcp add teamengage --global -- '/fixture/te' 'mcp' '--profile' 'coder'`,
    );

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      type: "local",
      command: ["/fixture/te", "mcp", "--profile", "coder"],
    });
    expect(lstatSync(join(home, USER_SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects its own markers and reports an empty home as absent", () => {
    const adapter = opencodeAdapter({ pathDirs: [] });

    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, ".config/opencode/opencode.json");
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.some((h) => h.where.endsWith(join(".config", "opencode", "opencode.json")))).toBe(
      true,
    );
  });

  it("without opencode on PATH the plan is a manual step with the paste-ready block", () => {
    const { home, ws } = tmpHome();
    const plan = opencodeAdapter({ pathDirs: [] }).plan(
      { home, workspaceRoot: ws, teCommand: "/fixture/te" },
      "workspace",
    );
    const manual = plan.changes.find((c) => c.kind === "manual" && c.target.includes("mcp"));
    expect(manual).toBeDefined();
    // the paste block carries the client's own shape — never a generic mcpServers object
    expect(manual!.target).toContain('"type": "local"');
    expect(manual!.target).toContain('"command"');
    expect(manual!.note).toContain("not on PATH");
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    const adapter = opencodeAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "workspace");
    expect(plan.server.transport).toBe("stdio");
    if (plan.server.transport === "stdio") {
      expect(plan.server.command).toBe(process.execPath);
      expect(plan.server.args).toContain("mcp");
      expect(plan.server.args).toContain("--profile");
      expect(plan.server.args).toContain("coder");
    }
    expect(plan.userActions.join(" ")).toContain("'te' is not on PATH");
  });

  it("a workspace plan without a workspace root becomes a manual step", () => {
    const { home } = tmpHome();
    const plan = opencodeAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
