import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, lstatSync, existsSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectAgentDirs, removeSourceLinks, repoSkills, skillState, survey, skillsCmd } from "./skills.js";

/** a fake repo skills/ + fake agent homes under one tmp root */
let root: string;
let skillsDir: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "te-skills-"));
  skillsDir = join(root, "skills");
  home = join(root, "home");
  for (const s of ["te-alpha", "te-beta"]) {
    mkdirSync(join(skillsDir, s), { recursive: true });
    writeFileSync(join(skillsDir, s, "SKILL.md"), `# ${s} v1\n`);
    writeFileSync(join(skillsDir, s, "README.md"), `${s} readme\n`);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("skillState / survey", () => {
  it("classifies linked, stale copy, synced copy, missing, broken", () => {
    const agent = join(root, "agent1");
    mkdirSync(agent, { recursive: true });
    symlinkSync(join(skillsDir, "te-alpha"), join(agent, "te-alpha"), "dir");
    expect(skillState(join(agent, "te-alpha"), join(skillsDir, "te-alpha"))).toBe("linked");
    expect(skillState(join(agent, "te-beta"), join(skillsDir, "te-beta"))).toBe("missing");

    mkdirSync(join(agent, "te-beta"), { recursive: true });
    writeFileSync(join(agent, "te-beta", "SKILL.md"), "old text\n");
    writeFileSync(join(agent, "te-beta", "README.md"), "te-beta readme\n");
    expect(skillState(join(agent, "te-beta"), join(skillsDir, "te-beta"))).toBe("stale");

    mkdirSync(join(agent, "te-copy"), { recursive: true });
    writeFileSync(join(agent, "te-copy", "SKILL.md"), "x\n");
    mkdirSync(join(skillsDir, "te-copy"), { recursive: true });
    writeFileSync(join(skillsDir, "te-copy", "SKILL.md"), "x\n");
    expect(skillState(join(agent, "te-copy"), join(skillsDir, "te-copy"))).toBe("copy");

    symlinkSync(join(root, "gone"), join(agent, "te-broken"), "dir");
    expect(skillState(join(agent, "te-broken"), join(skillsDir, "te-alpha"))).toBe("broken");

    expect(repoSkills(skillsDir)).toEqual(["te-alpha", "te-beta", "te-copy"]);
    const rows = survey([agent], skillsDir);
    expect(rows.find((r) => r.skill === "te-alpha")!.state).toBe("linked");
    expect(rows.find((r) => r.skill === "te-beta")!.state).toBe("stale");
  });
});

describe("skillsCmd --install/--uninstall (tmp home)", () => {
  it("links repo skills into the agent dir and moves real dirs aside", async () => {
    const agent = join(home, ".claude", "skills");
    mkdirSync(join(agent, "te-alpha"), { recursive: true });
    writeFileSync(join(agent, "te-alpha", "SKILL.md"), "stale\n");

    const code = await skillsCmd(["--install", "--dir", agent], home, skillsDir);
    expect(code).toBe(0);
    for (const s of ["te-alpha", "te-beta", "te-copy"]) {
      expect(lstatSync(join(agent, s)).isSymbolicLink()).toBe(true);
    }
    // TE-0195: the moved-aside copy leaves the live dir — the IDE scans
    // every subfolder, so a backup inside it would load as a second skill
    expect(readdirSync(agent).filter((n) => n.includes(".bak-") || n.includes(".te-bak-"))).toHaveLength(0);
    const bakRoot = join(home, ".teamengage", "skill-backups", "claude");
    const baks = readdirSync(bakRoot).filter((n) => n.startsWith("te-alpha-"));
    expect(baks).toHaveLength(1);
    expect(readFileSyncSafe(join(bakRoot, baks[0], "SKILL.md"))).toBe("stale\n");
  });

  it("install sweeps old *.bak-* folders out of the live dir and reports them", async () => {
    const agent = join(home, ".codeium", "windsurf", "skills");
    mkdirSync(join(agent, "te-old.bak-20261101"), { recursive: true });
    writeFileSync(join(agent, "te-old.bak-20261101", "SKILL.md"), "ancient\n");
    mkdirSync(join(agent, "te-alpha.te-bak-20261102"), { recursive: true });
    writeFileSync(join(agent, "te-alpha.te-bak-20261102", "SKILL.md"), "older\n");

    const code = await skillsCmd(["--install", "--dir", agent], home, skillsDir);
    expect(code).toBe(0);
    expect(readdirSync(agent).filter((n) => n.includes(".bak-"))).toHaveLength(0);
    const bakRoot = join(home, ".teamengage", "skill-backups", "windsurf");
    expect(readFileSyncSafe(join(bakRoot, "te-old.bak-20261101", "SKILL.md"))).toBe("ancient\n");
    expect(readFileSyncSafe(join(bakRoot, "te-alpha.te-bak-20261102", "SKILL.md"))).toBe("older\n");
  });

  it("is idempotent", async () => {
    const agent = join(home, ".claude", "skills");
    const first = readdirSync(agent).sort();
    expect(await skillsCmd(["--install", "--dir", agent], home, skillsDir)).toBe(0);
    expect(readdirSync(agent).sort()).toEqual(first);
  });

  it("--check fails on drift and passes when all linked", async () => {
    const agent = join(home, ".config", "devin", "skills");
    mkdirSync(agent, { recursive: true });
    mkdirSync(join(agent, "te-alpha"), { recursive: true });
    expect(await skillsCmd(["--check", "--dir", agent], home, skillsDir)).toBe(1);
    expect(await skillsCmd(["--install", "--dir", agent], home, skillsDir)).toBe(0);
    expect(await skillsCmd(["--check", "--dir", agent], home, skillsDir)).toBe(0);
  });

  it("--uninstall removes only links into this repo", async () => {
    const agent = join(home, ".claude", "skills");
    const foreign = join(root, "other-repo", "te-foreign");
    mkdirSync(foreign, { recursive: true });
    symlinkSync(foreign, join(agent, "te-foreign"), "dir");
    const mine = mkdtempSync(join(tmpdir(), "te-own-"));
    mkdirSync(join(mine, "keepme"), { recursive: true });
    mkdirSync(join(agent, "te-own"), { recursive: true });

    expect(await skillsCmd(["--uninstall", "--dir", agent], home, skillsDir)).toBe(0);
    expect(existsSync(join(agent, "te-alpha"))).toBe(false);
    expect(existsSync(join(agent, "te-beta"))).toBe(false);
    expect(lstatSync(join(agent, "te-foreign")).isSymbolicLink()).toBe(true); // untouched
    expect(lstatSync(join(agent, "te-own")).isDirectory()).toBe(true); // real dir untouched
    rmSync(mine, { recursive: true, force: true });
  });

  // TE-0736: a link another selected integration still needs survives —
  // the shared keep set is matched on the resolved link target.
  it("removeSourceLinks leaves links whose targets are in the keep set", async () => {
    const agent = join(home, ".claude", "skills");
    // the previous test uninstalled — relink first
    expect(await skillsCmd(["--install", "--dir", agent], home, skillsDir)).toBe(0);
    for (const s of ["te-alpha", "te-beta"]) {
      expect(lstatSync(join(agent, s)).isSymbolicLink()).toBe(true);
    }
    const keep = new Set([join(skillsDir, "te-alpha")]);
    removeSourceLinks(agent, [skillsDir], keep);
    expect(lstatSync(join(agent, "te-alpha")).isSymbolicLink()).toBe(true); // kept
    expect(existsSync(join(agent, "te-beta"))).toBe(false); // removed
    // restore for later tests that expect a fully linked dir
    expect(await skillsCmd(["--install", "--dir", agent], home, skillsDir)).toBe(0);
  });
});



describe("pack skills scoped to one workspace", () => {
  function writePackWorkspace(): { home: string; wsRoot: string; skillDir: string } {
    const base = mkdtempSync(join(root, "pack-ws-"));
    const wsHome = join(base, "home");
    const wsRoot = join(base, "ws");
    const packDir = join(wsRoot, "packs", "strategy");
    const skillDir = join(packDir, "skills", "strategy-ingest");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(join(wsHome, ".claude", "skills"), { recursive: true });
    mkdirSync(join(wsHome, ".teamengage"), { recursive: true });
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    writeFileSync(
      join(packDir, "pack.yaml"),
      readFileSync(join(repoRoot, "demos", "strategy", "packs", "strategy", "pack.yaml"), "utf8"),
    );
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: strategy-ingest\ndescription: ingest strategy documents\n---\n\nUse this only in the strategy workspace.\n",
    );
    writeFileSync(join(wsRoot, "workspace.yaml"), "name: strategy_ws\nprefix: SW\npacks: [strategy]\n");
    writeFileSync(
      join(wsHome, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  strategy_ws:\n    root: ${wsRoot}\n`,
    );
    return { home: wsHome, wsRoot, skillDir };
  }

  it("--install --ws links pack skills into project dirs and never into the home dirs", async () => {
    const ws = writePackWorkspace();
    expect(await skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);

    for (const agentDir of projectAgentDirs(ws.wsRoot)) {
      const link = join(agentDir, "strategy-ingest");
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(ws.skillDir));
    }
    expect(existsSync(join(ws.home, ".claude", "skills", "strategy-ingest"))).toBe(false);
    expect(lstatSync(join(ws.home, ".claude", "skills", "te-alpha")).isSymbolicLink()).toBe(true);
  });

  it("--check reports a missing pack skill, with and without --ws", async () => {
    const ws = writePackWorkspace();
    expect(await skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);
    expect(await skillsCmd(["--check", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);

    unlinkSync(join(ws.wsRoot, ".claude", "skills", "strategy-ingest"));

    expect(await skillsCmd(["--check", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(1);
    expect(await skillsCmd(["--check"], ws.home, skillsDir)).toBe(1);
  });

  it("--check reports a copied pack skill as drift", async () => {
    const ws = writePackWorkspace();
    expect(await skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);
    const link = join(ws.wsRoot, ".claude", "skills", "strategy-ingest");
    unlinkSync(link);
    mkdirSync(link, { recursive: true });
    writeFileSync(join(link, "SKILL.md"), readFileSync(join(ws.skillDir, "SKILL.md"), "utf8"));

    expect(skillState(link, ws.skillDir)).toBe("copy");
    expect(await skillsCmd(["--check", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(1);
  });
});

// TE-0746: a workspace keeps its own skills in <task folder>/skills/ —
// installed and drift-checked like pack skills, refusable on name clashes.
describe("workspace skills", () => {
  function writeWorkspaceSkills(): { home: string; wsRoot: string; skillDir: string } {
    const base = mkdtempSync(join(root, "ws-skills-"));
    const wsHome = join(base, "home");
    const wsRoot = join(base, "ws");
    const packDir = join(wsRoot, "packs", "strategy");
    const packSkillDir = join(packDir, "skills", "strategy-ingest");
    const skillDir = join(wsRoot, "skills", "house-style");
    mkdirSync(packSkillDir, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(join(wsHome, ".claude", "skills"), { recursive: true });
    mkdirSync(join(wsHome, ".teamengage"), { recursive: true });
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    writeFileSync(
      join(packDir, "pack.yaml"),
      readFileSync(join(repoRoot, "demos", "strategy", "packs", "strategy", "pack.yaml"), "utf8"),
    );
    writeFileSync(
      join(packSkillDir, "SKILL.md"),
      "---\nname: strategy-ingest\ndescription: ingest strategy documents\n---\n\nUse this only in the strategy workspace.\n",
    );
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: house-style\ndescription: house style rules\n---\n\nWrite like the house.\n",
    );
    writeFileSync(join(wsRoot, "workspace.yaml"), "name: strategy_ws\nprefix: SW\npacks: [strategy]\n");
    writeFileSync(
      join(wsHome, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  strategy_ws:\n    root: ${wsRoot}\n`,
    );
    return { home: wsHome, wsRoot, skillDir };
  }

  it("--install --ws links workspace skills into the project dirs, pointing into the plans repo", async () => {
    const ws = writeWorkspaceSkills();
    expect(await skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);

    for (const agentDir of projectAgentDirs(ws.wsRoot)) {
      const link = join(agentDir, "house-style");
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(ws.skillDir));
      // the pack skill still installs beside it
      expect(lstatSync(join(agentDir, "strategy-ingest")).isSymbolicLink()).toBe(true);
    }
    // project dirs only — never the home dirs
    expect(existsSync(join(ws.home, ".claude", "skills", "house-style"))).toBe(false);
  });

  it("--install --ws --home links pack and workspace skills into the home dirs and leaves kernel links alone", async () => {
    const ws = writeWorkspaceSkills();
    // kernel links first, the way a plain --install leaves them
    expect(await skillsCmd(["--install"], ws.home, skillsDir)).toBe(0);
    const kernelLink = join(ws.home, ".claude", "skills", "te-alpha");
    expect(realpathSync(kernelLink)).toBe(realpathSync(join(skillsDir, "te-alpha")));

    expect(await skillsCmd(["--install", "--ws", "strategy_ws", "--home"], ws.home, skillsDir)).toBe(0);

    const homeSkills = join(ws.home, ".claude", "skills");
    for (const name of ["house-style", "strategy-ingest"]) {
      const link = join(homeSkills, name);
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
    }
    expect(realpathSync(join(homeSkills, "house-style"))).toBe(realpathSync(ws.skillDir));
    // kernel te-* links untouched — still the same links to the repo skills
    expect(lstatSync(kernelLink).isSymbolicLink()).toBe(true);
    expect(realpathSync(kernelLink)).toBe(realpathSync(join(skillsDir, "te-alpha")));
    // and nothing landed in the project dirs
    expect(existsSync(join(ws.wsRoot, ".claude", "skills", "house-style"))).toBe(false);
  });

  it("--check --ws reports a copied workspace skill as drift", async () => {
    const ws = writeWorkspaceSkills();
    expect(await skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);
    expect(await skillsCmd(["--check", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(0);

    const link = join(ws.wsRoot, ".claude", "skills", "house-style");
    unlinkSync(link);
    mkdirSync(link, { recursive: true });
    writeFileSync(join(link, "SKILL.md"), readFileSync(join(ws.skillDir, "SKILL.md"), "utf8"));

    expect(skillState(link, ws.skillDir)).toBe("copy");
    expect(await skillsCmd(["--check", "--ws", "strategy_ws"], ws.home, skillsDir)).toBe(1);
  });

  it("refuses a workspace skill named like a kernel skill or a pack skill, naming both sources", async () => {
    const ws = writeWorkspaceSkills();
    mkdirSync(join(ws.wsRoot, "skills", "te-alpha"), { recursive: true });
    writeFileSync(join(ws.wsRoot, "skills", "te-alpha", "SKILL.md"), "---\nname: te-alpha\ndescription: x\n---\n");
    await expect(skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).rejects.toThrow(
      /collides with the kernel skill 'te-alpha'/,
    );

    rmSync(join(ws.wsRoot, "skills", "te-alpha"), { recursive: true, force: true });
    mkdirSync(join(ws.wsRoot, "skills", "strategy-ingest"), { recursive: true });
    writeFileSync(
      join(ws.wsRoot, "skills", "strategy-ingest", "SKILL.md"),
      "---\nname: strategy-ingest\ndescription: x\n---\n",
    );
    await expect(skillsCmd(["--install", "--ws", "strategy_ws"], ws.home, skillsDir)).rejects.toThrow(
      /collides with the pack skill 'strategy-ingest' \(pack 'strategy'\)/,
    );
  });
});

function readFileSyncSafe(p: string): string {
  return readFileSync(p, "utf8");
}

// TE-0355: SKILL.md stays main-path sized — the two workhorse skills get a
// larger budget, te-plan a middle one, the rest the small one. Rare-path
// text moves to a MORE.md next to the skill instead of growing SKILL.md.
describe("repo skills size budget", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const realSkills = join(repoRoot, "skills");
  const budget = (name: string) =>
    name === "te-work" || name === "te-review" ? 8_000 : name === "te-plan" ? 7_000 : 5_000;

  for (const skill of repoSkills(realSkills)) {
    it(`${skill}/SKILL.md fits its budget`, () => {
      const size = Buffer.byteLength(readFileSync(join(realSkills, skill, "SKILL.md"), "utf8"));
      expect(size, `${skill}/SKILL.md is ${size} chars; budget is ${budget(skill)}`).toBeLessThanOrEqual(budget(skill));
    });
  }
});

// TE-0519: a spawned agent must reach the daemon that spawned it — every
// literal daemon URL in the skills sits inside a ${TE_URL:-…} fallback, so
// TE_URL (set by dispatch and te run) wins and 127.0.0.1:4747 is only the
// default for interactive use.
describe("repo skills daemon URL", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const realSkills = join(repoRoot, "skills");
  const FALLBACK = "${TE_URL:-http://127.0.0.1:4747}";

  const mdFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? mdFiles(join(dir, e.name)) : e.name.endsWith(".md") ? [join(dir, e.name)] : [],
    );

  it("no skill file holds a daemon URL outside a ${TE_URL:-…} fallback", () => {
    for (const file of mdFiles(realSkills)) {
      const bare = readFileSync(file, "utf8").split(FALLBACK).join("");
      expect(bare, `${file} names 127.0.0.1:4747 with no TE_URL fallback`).not.toContain("127.0.0.1:4747");
    }
  });
});

describe("te skills --author (TE-0825)", () => {
  function writeAuthorWorkspace(): { home: string; wsRoot: string } {
    const base = mkdtempSync(join(root, "author-ws-"));
    const wsHome = join(base, "home");
    const wsRoot = join(base, "ws");
    const genSkills = join(wsHome, ".teamengage", "generated", "skills", "te-ws1");
    mkdirSync(genSkills, { recursive: true });
    mkdirSync(join(wsHome, ".claude", "skills"), { recursive: true });
    mkdirSync(wsRoot, { recursive: true });
    writeFileSync(
      join(wsHome, ".teamengage", "generated", "state.json"),
      JSON.stringify({ entries: { "te-ws1": { workspace: "ws1" } } }),
    );
    writeFileSync(join(genSkills, "SKILL.md"), "# te-ws1\n");
    writeFileSync(join(wsRoot, "workspace.yaml"), "name: ws1\nprefix: W1\n");
    writeFileSync(
      join(wsHome, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  ws1:\n    root: ${wsRoot}\n`,
    );
    writeFileSync(
      join(wsRoot, "opener-skill.yaml"),
      "last_run:\n  at: 2026-12-17T10:00:00.000Z\n  result: ok\n",
    );
    return { home: wsHome, wsRoot };
  }

  it("refuses a missing workspace name, and an unregistered one fails before the daemon starts", async () => {
    expect(await skillsCmd(["--author"], home, skillsDir)).toBe(1);
    expect(await skillsCmd(["--author", "--check"], home, skillsDir)).toBe(1);
    await expect(
      skillsCmd(["--author", "no-such-ws"], home, skillsDir),
    ).rejects.toThrow(/not registered/);
  });

  it("the report lists each generated skill's last author run from the plans dir", async () => {
    const ws = writeAuthorWorkspace();
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await skillsCmd([], ws.home, skillsDir)).toBe(0);
    } finally {
      process.stdout.write = orig;
    }
    const text = out.join("");
    expect(text).toContain("opener skill authors:");
    expect(text).toContain("te-ws1 (ws1): last run 2026-12-17T10:00:00.000Z — ok");
  });
});
