import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyPlan,
  configEdit,
  fileCopy,
  linkTo,
  manualStep,
  previewPlan,
  removePlan,
  runCommand,
  serverEntryFor,
  SETUP_SERVER_NAME,
} from "./changes.js";
import { formatForFile } from "./formats/index.js";
import { httpServerSpec, stdioServerSpec, type SetupEnv, type SetupPlan } from "./types.js";

/** a fake home for every fixture — never the real one */
let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-setup-changes-"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

let n = 0;
/** a fresh subdirectory per test, under the fixture home */
function area(): string {
  const dir = join(home, `a${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const env = (ws?: string): SetupEnv => ({ home, workspaceRoot: ws, teCommand: "te" });

function plan(changes: SetupPlan["changes"], userActions: string[] = []): SetupPlan {
  return {
    client: "fixture-ide",
    scope: "user",
    server: stdioServerSpec(),
    changes,
    userActions,
  };
}

/** a config file with comments, other servers, instructions and permissions */
function richConfig(): string {
  return [
    "// the user's own MCP config",
    "{",
    "  // keep this comment",
    '  "mcpServers": {',
    '    "other": { "command": "other-tool" }',
    "  },",
    '  "permissions": { "allow": ["Read"] },',
    '  "instructions": "never run tests"',
    "}",
    "",
  ].join("\n");
}

describe("serverEntryFor", () => {
  it("maps stdio and http specs to client entries", () => {
    expect(serverEntryFor(stdioServerSpec())).toEqual({ command: "te", args: ["mcp"] });
    expect(serverEntryFor(stdioServerSpec("te", "coder"))).toEqual({
      command: "te",
      args: ["mcp", "--profile", "coder"],
    });
    expect(serverEntryFor(httpServerSpec())).toEqual({ url: "http://127.0.0.1:4747/mcp" });
  });
});

describe("apply: preserving edits", () => {
  it("adds the entry to a JSONC config and preserves comments, other servers and permissions", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, richConfig());
    const report = applyPlan(env(), plan([configEdit(file, undefined, "add it")]));

    expect(report.result).toBe("configured");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("// the user's own MCP config");
    expect(text).toContain("// keep this comment");
    expect(text).toContain('"other": { "command": "other-tool" }');
    expect(text).toContain('"permissions": { "allow": ["Read"] }');
    expect(text).toContain('"instructions": "never run tests"');
    expect(text).toContain(`"${SETUP_SERVER_NAME}"`);
    expect(text).toContain('"command": "te"');
  });

  it("honours a custom servers-map pointer (file#/mcp/servers)", () => {
    const dir = area();
    const file = join(dir, "opencode.jsonc");
    writeFileSync(file, '{ "mcp": { "servers": {} } }\n');
    const report = applyPlan(env(), plan([configEdit(file, ["mcp", "servers"], "add it")]));
    expect(report.result).toBe("configured");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    expect(parsed.mcp.servers[SETUP_SERVER_NAME]).toEqual({ command: "te", args: ["mcp"] });
  });

  it("appends a TOML table without touching the rest of the file", () => {
    const dir = area();
    const file = join(dir, "config.toml");
    writeFileSync(file, '# my settings\nmodel = "o4"\n\n[mcp_servers.other]\ncommand = "x"\n');
    const report = applyPlan(env(), plan([configEdit(file, ["mcp_servers"], "add it")]));
    expect(report.result).toBe("configured");
    const text = readFileSync(file, "utf8");
    expect(text).toContain('# my settings\nmodel = "o4"');
    expect(text).toContain('[mcp_servers.other]\ncommand = "x"');
    expect(text).toContain(`[mcp_servers.${SETUP_SERVER_NAME}]\ncommand = "te"\nargs = ["mcp"]`);
  });

  it("edits YAML and keeps comments and other keys", () => {
    const dir = area();
    const file = join(dir, "config.yaml");
    writeFileSync(file, "# user file\nmcpServers:\n  other:\n    command: x\npermissions: [a]\n");
    const report = applyPlan(env(), plan([configEdit(file, undefined, "add it")]));
    expect(report.result).toBe("configured");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# user file");
    expect(text).toContain("other:");
    expect(text).toContain("permissions:");
    expect(text).toContain(`${SETUP_SERVER_NAME}:`);
  });

  it("a second identical setup produces no diff and changes no bytes", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, richConfig());
    const p = plan([configEdit(file, undefined, "add it")]);
    applyPlan(env(), p);
    const written = readFileSync(file, "utf8");

    const second = previewPlan(env(), p);
    expect(second.changes.map((c) => c.effect)).toEqual(["unchanged"]);
    const report = applyPlan(env(), p);
    expect(report.outcomes.map((o) => o.state)).toEqual(["unchanged"]);
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  it("a conflicting entry requires a choice — default is a manual step", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, '{ "mcpServers": { "teamengage": { "command": "old" } } }\n');
    const before = readFileSync(file, "utf8");
    const p = plan([configEdit(file, undefined, "add it")]);

    const preview = previewPlan(env(), p);
    expect(preview.changes[0].effect).toBe("conflict");

    const report = applyPlan(env(), p);
    expect(report.result).toBe("user_action_required");
    expect(report.outcomes[0].state).toBe("manual");
    expect(report.userActions.join("\n")).toContain("different 'teamengage' entry");
    expect(readFileSync(file, "utf8")).toBe(before); // untouched
  });

  it("honours the keep and replace choices on a conflict", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, '{ "mcpServers": { "teamengage": { "command": "old" } } }\n');
    const p = plan([configEdit(file, undefined, "add it")]);

    const kept = applyPlan(env(), p, { onConflict: () => "keep" });
    expect(kept.outcomes[0].state).toBe("retained");
    expect(readFileSync(file, "utf8")).toContain('"old"');

    const replaced = applyPlan(env(), p, { onConflict: () => "replace" });
    expect(replaced.outcomes[0].state).toBe("applied");
    const text = readFileSync(file, "utf8");
    expect(text).toContain('"command": "te"');
    expect(text).not.toContain('"old"');
  });

  it("a file that cannot be parsed becomes a manual step, never a rewrite", () => {
    const dir = area();
    const file = join(dir, "broken.json");
    const broken = '{ "mcpServers": { , not json';
    writeFileSync(file, broken);
    const report = applyPlan(env(), plan([configEdit(file, undefined, "add it")]));
    expect(report.result).toBe("user_action_required");
    expect(report.outcomes[0].state).toBe("manual");
    expect(readFileSync(file, "utf8")).toBe(broken);
  });

  it("a format with no safe edit method becomes a manual step", () => {
    const dir = area();
    const file = join(dir, "settings.ini");
    writeFileSync(file, "[x]\n");
    const report = applyPlan(env(), plan([configEdit(file, undefined, "add it")]));
    expect(report.result).toBe("user_action_required");
    expect(report.outcomes[0].state).toBe("manual");
  });
});

describe("preview and consent write nothing", () => {
  it("previewPlan leaves the tree untouched", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, "{}\n");
    const listing = () => readdirSync(dir).sort();
    const before = listing();
    const preview = previewPlan(env(), plan([configEdit(file, undefined, "add it")]));
    expect(preview.lines.join("\n")).toContain(SETUP_SERVER_NAME);
    expect(listing()).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
  });

  it("a cancelled apply writes nothing", () => {
    const dir = area();
    const file = join(dir, "config.json");
    const dest = join(dir, "note.txt");
    const src = join(dir, "src.txt");
    writeFileSync(file, "{}\n");
    writeFileSync(src, "payload\n");
    const report = applyPlan(
      env(),
      plan([configEdit(file, undefined, "x"), fileCopy(dest, src, "y")]),
      { confirm: () => false },
    );
    expect(report.cancelled).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    expect(existsSync(dest)).toBe(false);
  });

  it("writes are atomic — no temp files left, and backups land under home, outside the project", () => {
    const dir = area();
    const ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true });
    const file = join(ws, ".mcp.json");
    writeFileSync(file, '{ "mcpServers": { "other": {"command": "x"} } }\n');
    const original = readFileSync(file, "utf8");

    const report = applyPlan(env(ws), plan([configEdit(file, undefined, "add it")]));
    expect(report.result).toBe("configured");
    expect(report.backupDir).toBeDefined();
    expect(report.backupDir!.startsWith(join(home, ".teamengage", "setup-backups"))).toBe(true);
    expect(report.backupDir!.startsWith(ws)).toBe(false); // never inside the project
    const backups = readdirSync(report.backupDir!);
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(report.backupDir!, backups[0]), "utf8")).toBe(original);
    // no temp-file litter beside the target
    expect(readdirSync(ws).filter((f) => f.includes(".te-tmp-"))).toHaveLength(0);
  });

  it("backups stay private — 0700 dirs and 0600 files, even from a wider source", () => {
    const dir = area();
    chmodSync(dir, 0o755); // a wide home — the chain must not reach it
    const file = join(dir, "config.json");
    writeFileSync(file, richConfig());
    chmodSync(file, 0o644); // a permissive config holding tokens

    const local: SetupEnv = { home: dir, teCommand: "te" };
    const report = applyPlan(local, plan([configEdit(file, undefined, "add it")]));
    expect(report.result).toBe("configured");
    expect(report.backupDir).toBeDefined();

    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(report.backupDir!)).toBe(0o700);
    expect(mode(dirname(report.backupDir!))).toBe(0o700); // setup-backups
    expect(mode(join(dir, ".teamengage"))).toBe(0o700);
    expect(mode(dir)).toBe(0o755); // the home dir itself is left alone
    const backups = readdirSync(report.backupDir!);
    expect(backups).toHaveLength(1);
    expect(mode(join(report.backupDir!, backups[0]))).toBe(0o600);
  });

  it("a write keeps the target's own permissions — a 0600 config stays 0600", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, richConfig());
    chmodSync(file, 0o600);

    const report = applyPlan(env(), plan([configEdit(file, undefined, "add it")]));
    expect(report.result).toBe("configured");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain(`"${SETUP_SERVER_NAME}"`);
  });
});

describe("removal", () => {
  it("removes only the entry and preserves later user edits and other servers", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, richConfig());
    const p = plan([configEdit(file, undefined, "add it")]);
    applyPlan(env(), p);

    // the user edits the file after setup — a comment and a permission
    const edited = readFileSync(file, "utf8").replace(
      '"permissions": { "allow": ["Read"] }',
      '"permissions": { "allow": ["Read", "Write"] }, // user widened this',
    );
    writeFileSync(file, edited);

    const report = removePlan(env(), p);
    expect(report.result).toBe("configured");
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(`"${SETUP_SERVER_NAME}"`);
    expect(text).toContain('"other": { "command": "other-tool" }');
    expect(text).toContain('"permissions": { "allow": ["Read", "Write"] }, // user widened this');
    expect(text).toContain('"instructions": "never run tests"');
  });

  it("leaves a user-edited entry alone — removal needs a choice", () => {
    const dir = area();
    const file = join(dir, "config.json");
    writeFileSync(file, richConfig());
    const p = plan([configEdit(file, undefined, "add it")]);
    applyPlan(env(), p);
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace('"command": "te"', '"command": "my-te"'),
    );
    const report = removePlan(env(), p);
    expect(report.outcomes[0].state).toBe("manual");
    expect(readFileSync(file, "utf8")).toContain('"my-te"');
  });

  it("removes TOML and YAML entries without touching neighbours", () => {
    const dir = area();
    const toml = join(dir, "config.toml");
    writeFileSync(toml, '[mcp_servers.other]\ncommand = "x"\n');
    const yaml = join(dir, "config.yaml");
    writeFileSync(yaml, "mcpServers:\n  other:\n    command: x\n");
    const p = plan([
      configEdit(toml, ["mcp_servers"], "add toml"),
      configEdit(yaml, undefined, "add yaml"),
    ]);
    applyPlan(env(), p);
    const report = removePlan(env(), p);
    expect(report.result).toBe("configured");
    expect(readFileSync(toml, "utf8")).toBe('[mcp_servers.other]\ncommand = "x"\n');
    expect(readFileSync(yaml, "utf8")).toBe("mcpServers:\n  other:\n    command: x\n");
  });

  it("removes a file-write only when the file still matches its source", () => {
    const dir = area();
    const src = join(dir, "src.txt");
    const dest = join(dir, "dest.txt");
    writeFileSync(src, "payload\n");
    const p = plan([fileCopy(dest, src, "install the file")]);
    applyPlan(env(), p);
    writeFileSync(dest, "user edited\n");

    const conflicted = removePlan(env(), p);
    expect(conflicted.outcomes[0].state).toBe("manual");
    expect(readFileSync(dest, "utf8")).toBe("user edited\n");

    const forced = removePlan(env(), p, { onConflict: () => "replace" });
    expect(forced.outcomes[0].state).toBe("applied");
    expect(existsSync(dest)).toBe(false);
  });

  it("shared links survive while another selected integration needs them", () => {
    const dir = area();
    const skillSrc = join(dir, "repo-skills", "te-work");
    const link = join(dir, ".agent", "skills", "te-work");
    mkdirSync(skillSrc, { recursive: true });
    writeFileSync(join(skillSrc, "SKILL.md"), "# te-work\n");
    const p = (client: string): SetupPlan => ({
      client,
      scope: "user",
      server: stdioServerSpec(),
      changes: [linkTo(link, skillSrc, "link the skill")],
      userActions: [],
    });
    applyPlan(env(), p("ide-a"));
    applyPlan(env(), p("ide-b"));

    const removed = removePlan(env(), p("ide-a"), { keep: [p("ide-b")] });
    expect(removed.outcomes[0].state).toBe("retained");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    const gone = removePlan(env(), p("ide-b"));
    expect(gone.outcomes[0].state).toBe("applied");
    expect(existsSync(link)).toBe(false);
    expect(existsSync(join(skillSrc, "SKILL.md"))).toBe(true); // the source is untouched
  });

  it("a link replaced after setup is not silently removed", () => {
    const dir = area();
    const srcA = join(dir, "a");
    const srcB = join(dir, "b");
    const link = join(dir, "link");
    mkdirSync(srcA, { recursive: true });
    mkdirSync(srcB, { recursive: true });
    const p = plan([linkTo(link, srcA, "link a")]);
    applyPlan(env(), p);
    // the user repoints it
    unlinkSync(link);
    symlinkSync(srcB, link, "dir");

    const report = removePlan(env(), p);
    expect(report.outcomes[0].state).toBe("manual");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(srcB);
  });

  it("a command change becomes a manual step on removal", () => {
    const dir = area();
    const p = plan([runCommand("fixture-cli mcp add teamengage", "register")]);
    void dir;
    const report = removePlan(env(), p);
    expect(report.outcomes[0].state).toBe("manual");
    expect(report.userActions.join("\n")).toContain("fixture-cli");
  });
});

describe("workspace pack boundaries", () => {
  it("a source inside the workspace may only link inside the workspace", () => {
    const dir = area();
    const ws = join(dir, "ws");
    const packSkill = join(ws, "packs", "pack1", "skills", "pack-skill");
    mkdirSync(packSkill, { recursive: true });
    writeFileSync(join(packSkill, "SKILL.md"), "# pack-skill\n");
    const outsideLink = join(home, ".claude", "skills", "pack-skill");
    const insideLink = join(ws, ".claude", "skills", "pack-skill");

    const bad = plan([linkTo(outsideLink, packSkill, "leak")]);
    const report = applyPlan(env(ws), bad);
    expect(report.outcomes[0].state).toBe("manual");
    expect(report.userActions.join("\n")).toContain("workspace");
    expect(existsSync(outsideLink)).toBe(false);

    const good = plan([linkTo(insideLink, packSkill, "in-workspace")]);
    const ok = applyPlan(env(ws), good);
    expect(ok.result).toBe("configured");
    expect(lstatSync(insideLink).isSymbolicLink()).toBe(true);
  });
});

describe("other change kinds", () => {
  it("runs command changes through the injected runner", () => {
    const dir = area();
    void dir;
    const ran: string[] = [];
    const report = applyPlan(
      env(),
      plan([runCommand("fixture-cli mcp add teamengage", "register")]),
      {
        runCommand: (cmd) => {
          ran.push(cmd);
          return { ok: true, note: "ok" };
        },
      },
    );
    expect(ran).toEqual(["fixture-cli mcp add teamengage"]);
    expect(report.outcomes[0].state).toBe("applied");
  });

  it("a failed command lands as failed with the runner's note", () => {
    const report = applyPlan(env(), plan([runCommand("false", "register")]), {
      runCommand: () => ({ ok: false, note: "boom" }),
    });
    expect(report.outcomes[0].state).toBe("error");
    expect(report.result).toBe("user_action_required");
  });

  it("manual changes surface as user actions, never written", () => {
    const report = applyPlan(
      env(),
      plan([manualStep("open the MCP Store and press refresh", "client owns this")]),
    );
    expect(report.result).toBe("user_action_required");
    expect(report.userActions.join("\n")).toContain("open the MCP Store");
  });

  it("a malformed target becomes a manual step", () => {
    const report = applyPlan(env(), plan([{ kind: "symlink", target: "no-separator", note: "x" }]));
    expect(report.outcomes[0].state).toBe("manual");
  });
});

describe("format detection", () => {
  it("maps extensions to formats", () => {
    expect(formatForFile("a.json")).toBe("json");
    expect(formatForFile("a.jsonc")).toBe("jsonc");
    expect(formatForFile("a.toml")).toBe("toml");
    expect(formatForFile("a.yaml")).toBe("yaml");
    expect(formatForFile("a.yml")).toBe("yaml");
    expect(formatForFile("a.ini")).toBe("none");
    expect(formatForFile("Makefile")).toBe("none");
  });
});
