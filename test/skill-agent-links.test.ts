import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  lstatSync,
  existsSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { skillsCmd } from "../src/cli/commands/skills.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0818: a workspace skill's agent-dir links follow its lifecycle —
 * done links the skill folder into each agent home skills dir that
 * exists, hold/draft removes only the link that points at that folder.
 * The daemon start and a post-sync reindex never touch links; `te
 * skills --install/--check` apply the same rule. Every home is a tmp
 * dir — the real ~/.claude and friends are never touched.
 */

const T0 = "2026-12-01T00:00:00Z";

let home: string;
let root: string;
let plans: string;
let clock: FakeClock;
let store: PlansStore;
let ops: WorkspaceOps;

const CLAUDE = () => join(home, ".claude", "skills");
const DEVIN = () => join(home, ".config", "devin", "skills");
const WINDSURF = () => join(home, ".codeium", "windsurf", "skills");
const SKILL_DIR = (name: string) => join(root, "skills", name);

const skillDoc = (name: string, statusLine = "") =>
  `---\nname: ${name}\ndescription: the ${name} skill\n${statusLine}---\n# ${name}\n\nBody text.\n`;

const writeSkill = (name: string, statusLine = "") => {
  mkdirSync(SKILL_DIR(name), { recursive: true });
  writeFileSync(join(SKILL_DIR(name), "SKILL.md"), skillDoc(name, statusLine));
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-skill-links-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\nauto_archive_after: 1h\npacks: [teamengage]\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: WS-0001\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n",
  );
  // alpha: no status line (draft); beta: done; gamma: hold — the three
  // lifecycle positions a start must leave unlinked
  writeSkill("alpha");
  writeSkill("beta", "status: done\n");
  writeSkill("gamma", "status: hold\n");
  writeSkill("delta");
  writeSkill("epsilon");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  // two agent skill folders exist; windsurf's does not — the daemon
  // must link into the two and never create the third
  mkdirSync(CLAUDE(), { recursive: true });
  mkdirSync(DEVIN(), { recursive: true });

  clock = new FakeClock(T0);
  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);

  // the CLI's --ws lookup reads the machine registry
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  ws:\n    root: ${root}\n`,
  );
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("workspace skill agent links (TE-0818)", () => {
  it("daemon start links nothing — not even a skill already done", () => {
    for (const dir of [CLAUDE(), DEVIN()]) {
      for (const name of ["alpha", "beta", "gamma"]) {
        expect(existsSync(join(dir, name)), `${dir}/${name}`).toBe(false);
      }
    }
    expect(existsSync(WINDSURF())).toBe(false);
  });

  it("done adds one link in each agent skill folder that exists", async () => {
    const r = await ops.complete("alpha", "first used");
    expect(r.meta.status).toBe("done");
    for (const dir of [CLAUDE(), DEVIN()]) {
      const link = join(dir, "alpha");
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(SKILL_DIR("alpha")));
    }
    // no folder is created for an agent that is not installed
    expect(existsSync(join(home, ".codeium"))).toBe(false);
    expect(r.notes?.join("\n")).toContain("linked ");
  });

  it("hold and to_draft remove the links that point to this skill", async () => {
    await ops.hold("alpha", "out of season");
    for (const dir of [CLAUDE(), DEVIN()]) {
      expect(existsSync(join(dir, "alpha")), `${dir}/alpha`).toBe(false);
    }
    await ops.complete("alpha");
    expect(lstatSync(join(CLAUDE(), "alpha")).isSymbolicLink()).toBe(true);
    const r = await ops.toDraft("alpha", "rework");
    expect(r.meta.status).toBe("draft");
    for (const dir of [CLAUDE(), DEVIN()]) {
      expect(existsSync(join(dir, "alpha")), `${dir}/alpha`).toBe(false);
    }
  });

  it("a real folder or a foreign link with the same name is kept and named", async () => {
    // a real folder under claude, a link elsewhere under devin
    mkdirSync(join(CLAUDE(), "delta"), { recursive: true });
    writeFileSync(join(CLAUDE(), "delta", "SKILL.md"), "human copy\n");
    const foreign = join(root, "foreign-delta");
    mkdirSync(foreign, { recursive: true });
    symlinkSync(foreign, join(DEVIN(), "delta"), "dir");

    const r = await ops.complete("delta");
    expect(r.meta.status).toBe("done"); // the state change still lands
    const notes = r.notes?.join("\n") ?? "";
    expect(notes).toContain(join(CLAUDE(), "delta"));
    expect(notes).toContain(join(DEVIN(), "delta"));
    expect(lstatSync(join(CLAUDE(), "delta")).isDirectory()).toBe(true);
    expect(readFileSync(join(CLAUDE(), "delta", "SKILL.md"), "utf8")).toBe("human copy\n");
    expect(realpathSync(join(DEVIN(), "delta"))).toBe(realpathSync(foreign));

    // cleanup for the next tests
    rmSync(join(CLAUDE(), "delta"), { recursive: true, force: true });
    unlinkSync(join(DEVIN(), "delta")); // a symlink — unlink, rmSync hits EISDIR
    rmSync(foreign, { recursive: true, force: true });
  });

  it("a link error does not undo the state change — the reply shows it", async () => {
    // .codeium/windsurf exists as a FILE: the skills dir under it cannot
    // be created — the link step must fail into a note, not a refusal
    mkdirSync(join(home, ".codeium"), { recursive: true });
    writeFileSync(join(home, ".codeium", "windsurf"), "not a dir\n");

    const r = await ops.complete("epsilon");
    expect(r.meta.status).toBe("done");
    expect(store.idx.get("epsilon")?.meta.status).toBe("done");
    const notes = r.notes?.join("\n") ?? "";
    expect(notes).toContain("error ");
    expect(notes).toContain(WINDSURF());
    // the healthy dirs still got their links
    expect(lstatSync(join(CLAUDE(), "epsilon")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(DEVIN(), "epsilon")).isSymbolicLink()).toBe(true);

    rmSync(join(home, ".codeium", "windsurf"), { force: true });
    await ops.hold("epsilon");
    for (const dir of [CLAUDE(), DEVIN()]) {
      expect(existsSync(join(dir, "epsilon")), `${dir}/epsilon`).toBe(false);
    }
  });

  it("a daemon start and a post-sync reindex add or remove no link", async () => {
    const snapshot = () =>
      [CLAUDE(), DEVIN()].map((d) => (existsSync(d) ? readdirSync(d).sort() : []));
    const before = snapshot();
    // a sync lands as a reindex — statuses already in the lifecycle move nothing
    await store.reindex();
    expect(snapshot()).toEqual(before);
    // and a fresh store (daemon start) over the same workspace agrees
    const ws = resolveWorkspace(root, { home });
    const store2 = new PlansStore(ws, "test", clock);
    await store2.init();
    expect(snapshot()).toEqual(before);
  });
});

describe("te skills lifecycle rule (TE-0818)", () => {
  it("--install --ws --home links only done skills; --check flags a held link", async () => {
    // fresh skill files — the CLI reads them directly, the index is not involved
    writeSkill("eta", "status: done\n");
    writeSkill("theta", "status: hold\n");
    writeSkill("iota");

    expect(await skillsCmd(["--install"], home)).toBe(0); // kernel te-* links, as before
    expect(await skillsCmd(["--install", "--ws", "ws", "--home"], home)).toBe(0);

    for (const dir of [CLAUDE(), DEVIN()]) {
      expect(lstatSync(join(dir, "eta")).isSymbolicLink(), `${dir}/eta`).toBe(true);
      expect(realpathSync(join(dir, "eta"))).toBe(realpathSync(SKILL_DIR("eta")));
      expect(existsSync(join(dir, "theta")), `${dir}/theta`).toBe(false);
      expect(existsSync(join(dir, "iota")), `${dir}/iota`).toBe(false);
      // the repository's own te-* skills linked exactly as before
      expect(lstatSync(join(dir, "te-work")).isSymbolicLink(), `${dir}/te-work`).toBe(true);
    }
    expect(await skillsCmd(["--check", "--ws", "ws", "--home"], home)).toBe(0);

    // a link that outlived its skill's hold is drift --check must report
    symlinkSync(SKILL_DIR("theta"), join(CLAUDE(), "theta"), "dir");
    expect(await skillsCmd(["--check", "--ws", "ws", "--home"], home)).toBe(1);
    expect(await skillsCmd(["--install", "--ws", "ws", "--home"], home)).toBe(0);
    expect(existsSync(join(CLAUDE(), "theta"))).toBe(false); // install removes it
    expect(await skillsCmd(["--check", "--ws", "ws", "--home"], home)).toBe(0);
  });

  it("--install --ws (project dirs) applies the same done-only rule", async () => {
    expect(await skillsCmd(["--install", "--ws", "ws"], home)).toBe(0);
    for (const dir of [
      join(root, ".claude", "skills"),
      join(root, ".devin", "skills"),
      join(root, ".windsurf", "skills"),
    ]) {
      expect(lstatSync(join(dir, "eta")).isSymbolicLink(), `${dir}/eta`).toBe(true);
      expect(existsSync(join(dir, "theta")), `${dir}/theta`).toBe(false);
      expect(existsSync(join(dir, "iota")), `${dir}/iota`).toBe(false);
    }
  });
});
