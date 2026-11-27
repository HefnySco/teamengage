import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const registry = () => YAML.parse(readFileSync(join(home, ".teamengage", "workspaces.yaml"), "utf8"));

describe("te init", () => {
  it("--overlay tracks the task folder in place: skeleton + config, no plans git repo", async () => {
    const code = await initCmd(["--root", root, "--overlay", "--name", "tasks", "--prefix", "tk"], home);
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
    const log = execFileSync("git", ["log", "--oneline"], { cwd: join(root, ".teamengage"), encoding: "utf8" });
    expect(log).toContain("te: init workspace");
  });

  it("re-running init keeps an existing workspace.yaml", async () => {
    await initCmd(["--root", root, "--overlay", "--name", "tasks"], home);
    const first = readFileSync(join(root, ".teamengage", "workspace.yaml"), "utf8");
    await initCmd(["--root", root, "--overlay", "--name", "other"], home);
    expect(readFileSync(join(root, ".teamengage", "workspace.yaml"), "utf8")).toBe(first);
  });
});
