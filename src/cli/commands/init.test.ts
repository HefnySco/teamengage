import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { initCmd } from "./init.js";

/**
 * `te init` (TE-0266): creates the workspace skeleton, registers it in
 * ~/.teamengage/workspaces.yaml, seeds machine.yaml — overlay mode tracks the
 * task folder in place (no git init inside it), plain mode builds the plans
 * dir as its own git repo.
 */

let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "te-init-home-"));
  root = mkdtempSync(join(tmpdir(), "te-init-root-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const wsYaml = () => YAML.parse(readFileSync(join(root, ".teamengage", "workspace.yaml"), "utf8"));
const registry = () =>
  YAML.parse(readFileSync(join(home, ".teamengage", "workspaces.yaml"), "utf8"));

describe("te init", () => {
  it("--overlay tracks the task folder in place: skeleton + config, no plans git repo", async () => {
    const code = await initCmd(
      ["--root", root, "--overlay", "--name", "tasks", "--prefix", "tk"],
      home,
    );
    expect(code).toBe(0);
    // the skeleton dirs exist; the folder's own repo carries the plans, so no git init here
    for (const d of ["items", "claims", "decisions", "events"]) {
      expect(existsSync(join(root, ".teamengage", d)), `.teamengage/${d} missing`).toBe(true);
    }
    const cfg = wsYaml();
    expect(cfg).toMatchObject({ name: "tasks", prefix: "TK", mode: "overlay", commit: false });
    // registered for this machine, machine.yaml seeded
    expect(registry().workspaces.tasks.root).toBe(root);
    expect(readFileSync(join(home, ".teamengage", "machine.yaml"), "utf8")).toContain("name:");
    expect(existsSync(join(root, ".teamengage", ".git"))).toBe(false);
  });

  it("plain mode builds the plans dir as its own git repo with an initial commit", async () => {
    const code = await initCmd(["--root", root], home);
    expect(code).toBe(0);
    const cfg = wsYaml();
    // no --name: the workspace takes the folder name; default prefix is its first two letters
    expect(cfg.name).toBeTruthy();
    expect(cfg.resources.self).toEqual({ kind: "git", path: "." });
    const log = execFileSync("git", ["log", "--oneline"], {
      cwd: join(root, ".teamengage"),
      encoding: "utf8",
    });
    expect(log).toContain("te: init workspace");
  });

  it("re-running init keeps an existing workspace.yaml", async () => {
    await initCmd(["--root", root, "--overlay", "--name", "tasks"], home);
    const first = readFileSync(join(root, ".teamengage", "workspace.yaml"), "utf8");
    await initCmd(["--root", root, "--overlay", "--name", "other"], home);
    expect(readFileSync(join(root, ".teamengage", "workspace.yaml"), "utf8")).toBe(first);
  });

  it("TE-0824 generates the workspace opener skill and links it into installed agent dirs", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    expect(
      await initCmd(["--root", root, "--overlay", "--name", "tasks", "--prefix", "tk"], home),
    ).toBe(0);
    const skill = join(home, ".teamengage", "generated", "skills", "te-tasks", "SKILL.md");
    expect(existsSync(skill)).toBe(true);
    const text = readFileSync(skill, "utf8");
    // a fresh workspace.yaml names no packs — the default has no apps pack
    expect(text).toContain("does not load an apps pack");
    expect(text).toContain("## 1. Connect and get the live App list");
    const link = join(home, ".claude", "skills", "te-tasks");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("refuses a prefix another registered workspace uses, and names that workspace", async () => {
    expect(
      await initCmd(["--root", root, "--overlay", "--name", "tasks", "--prefix", "tk"], home),
    ).toBe(0);
    const other = mkdtempSync(join(tmpdir(), "te-init-other-"));
    try {
      const seen = await stderrOf(() =>
        initCmd(["--root", other, "--overlay", "--name", "other", "--prefix", "tk"], home),
      );
      expect(seen.code).toBe(1);
      expect(seen.text).toContain("prefix 'TK'");
      expect(seen.text).toContain("workspace 'tasks'");
      expect(registry().workspaces.other).toBeUndefined();
      expect(existsSync(join(other, ".teamengage", "workspace.yaml"))).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("TE-0669 --superglobal builds the shared workspace at ~/.teamengage/superglobal", async () => {
    const code = await initCmd(["--superGlobal"], home);
    expect(code).toBe(0);
    const sg = join(home, ".teamengage", "superglobal");
    const cfg = YAML.parse(readFileSync(join(sg, "workspace.yaml"), "utf8"));
    expect(cfg).toMatchObject({
      name: "superglobal",
      prefix: "SGL",
      plans: ".",
      sync: "manual",
      mode: "standard",
      packs: ["ops"],
    });
    expect(cfg.machine_merge).toBeUndefined();
    expect(registry().workspaces.superglobal).toEqual({ root: sg, superglobal: true });
    expect(readFileSync(join(sg, ".gitignore"), "utf8")).toContain("*.local");
    const log = execFileSync("git", ["log", "--oneline"], { cwd: sg, encoding: "utf8" });
    expect(log).toContain("te: init workspace");
  });

  it("TE-0669 refuses a second --superglobal and names the reason", async () => {
    expect(await initCmd(["--superglobal"], home)).toBe(0);
    const seen = await stderrOf(() => initCmd(["--superglobal", "--root", root], home));
    expect(seen.code).toBe(1);
    expect(seen.text).toContain("a superglobal workspace is already registered");
  });

  it("TE-0669 a project init beside a superglobal writes machine_merge: true", async () => {
    expect(await initCmd(["--superglobal"], home)).toBe(0);
    expect(await initCmd(["--root", root, "--overlay", "--name", "tasks"], home)).toBe(0);
    expect(wsYaml().machine_merge).toBe(true);
    // and a project born without one keeps the field absent
    const other = mkdtempSync(join(tmpdir(), "te-init-other-"));
    try {
      const h2 = mkdtempSync(join(tmpdir(), "te-init-home2-"));
      try {
        await initCmd(["--root", other, "--overlay", "--name", "plain"], h2);
        expect(
          YAML.parse(readFileSync(join(other, ".teamengage", "workspace.yaml"), "utf8"))
            .machine_merge,
        ).toBeUndefined();
      } finally {
        rmSync(h2, { recursive: true, force: true });
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("refuses a project prefix another registered workspace's project uses", async () => {
    expect(
      await initCmd(["--root", root, "--overlay", "--name", "tasks", "--prefix", "aa"], home),
    ).toBe(0);
    writeFileSync(
      join(root, ".teamengage", "workspace.yaml"),
      YAML.stringify({ ...wsYaml(), projects: { alpha: { prefix: "PP" } } }),
    );

    const other = mkdtempSync(join(tmpdir(), "te-init-other-"));
    try {
      mkdirSync(join(other, ".teamengage"), { recursive: true });
      writeFileSync(
        join(other, ".teamengage", "workspace.yaml"),
        "name: other\nprefix: BB\nprojects:\n  beta: { prefix: PP }\n",
      );
      const seen = await stderrOf(() =>
        initCmd(["--root", other, "--overlay", "--name", "other"], home),
      );
      expect(seen.code).toBe(1);
      expect(seen.text).toContain("prefix 'PP'");
      expect(seen.text).toContain("workspace 'tasks'");
      expect(seen.text).toContain("project 'alpha'");
      expect(registry().workspaces.other).toBeUndefined();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("--from needs a source", async () => {
    const seen = await stderrOf(() => initCmd(["--from"], home));
    expect(seen.code).toBe(2);
    expect(seen.text).toContain("usage: te init --from <git-url|dir>");
  });

  it("--from refuses a missing option value before it reads the kit", async () => {
    const seen = await stderrOf(() =>
      initCmd(["--from", join(root, "absent-kit"), "--name"], home),
    );
    expect(seen.code).toBe(2);
    expect(seen.text).toContain("--name needs a value");
  });

  it("--from refuses incompatible init modes", async () => {
    const superglobal = await stderrOf(() =>
      initCmd(["--from", join(root, "absent-kit"), "--superglobal"], home),
    );
    expect(superglobal.code).toBe(2);
    expect(superglobal.text).toContain("--superglobal cannot import a Contributor Kit");
    const plans = await stderrOf(() =>
      initCmd(["--from", join(root, "absent-kit"), "--plans", "x"], home),
    );
    expect(plans.code).toBe(2);
    expect(plans.text).toContain("--plans is not valid for a kit import");
  });
});

async function stderrOf(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const original = process.stderr.write;
  let text = "";
  process.stderr.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await run(), text };
  } finally {
    process.stderr.write = original;
  }
}
