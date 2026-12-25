import { describe, it, expect, afterEach } from "vitest";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { initCmd } from "../src/cli/commands/init.js";
import { kitCmd } from "../src/cli/commands/kit.js";
import { lsCmd } from "../src/cli/commands/read.js";
import { skillsCmd } from "../src/cli/commands/skills.js";
import { scanTaskTree } from "../src/core/files/source.js";
import { parseKitSeed } from "../src/core/kit/import.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

/**
 * TEO-0031: te init --from — a complete Contributor Kit becomes a registered
 * overlay workspace; its seeds land as draft tasks and its public skills are
 * installed with the workspace skill installer.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixtures", "kit");
const dirs: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-kit-import-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function captureOutput(
  fn: () => Promise<number>,
): Promise<{ code: number; text: string; error: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => (
    outChunks.push(String(chunk)),
    true
  )) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => (
    errChunks.push(String(chunk)),
    true
  )) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: outChunks.join(""), error: errChunks.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

function writePrivateWorkspace(base: string): { root: string; home: string; out: string } {
  const root = join(base, "private-workspace");
  const home = join(base, "home");
  const out = join(base, "public-kit");
  cpSync(join(fixtureRoot, "workspace"), root, { recursive: true });
  cpSync(join(fixtureRoot, "state"), join(root, ".teamengage"), { recursive: true });
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  kit-fixture:\n    root: ${JSON.stringify(root)}\n`,
  );
  return { root, home, out };
}

async function exportFixture(
  base: string,
): Promise<{ home: string; out: string; privateRoot: string }> {
  const { root, home, out } = writePrivateWorkspace(base);
  const exported = await captureOutput(() =>
    kitCmd(["export", "--ws", "kit-fixture", "--out", out], home),
  );
  expect(exported.code).toBe(0);
  expect(exported.error).toBe("");
  return { home, out, privateRoot: root };
}

function registry(home: string): { workspaces: Record<string, { root: string }> } {
  return YAML.parse(readFileSync(join(home, ".teamengage", "workspaces.yaml"), "utf8")) as {
    workspaces: Record<string, { root: string }>;
  };
}

function workspaceConfig(root: string): {
  name: string;
  prefix: string;
  mode: string;
  commit: boolean;
  packs: string[];
  domains: Record<string, unknown>;
  ignore: string[];
  kit: Record<string, unknown>;
} {
  return YAML.parse(readFileSync(join(root, ".teamengage", "workspace.yaml"), "utf8")) as {
    name: string;
    prefix: string;
    mode: string;
    commit: boolean;
    packs: string[];
    domains: Record<string, unknown>;
    ignore: string[];
    kit: Record<string, unknown>;
  };
}

function gitInit(dir: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "kit"], { cwd: dir });
}

async function listWithDaemon(
  home: string,
  root: string,
  name: string,
): Promise<{ code: number; text: string; error: string }> {
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([[name, { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  const daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
  try {
    return await captureOutput(() => lsCmd(["--ws", name], home));
  } finally {
    await daemon.close();
  }
}

describe("te init --from", () => {
  it("imports a fixture kit as a registered overlay workspace with seed drafts and installed skills", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    const target = join(base, "imported");

    const result = await captureOutput(() => initCmd(["--from", out, "--root", target], home));

    expect(result.code).toBe(0);
    expect(result.error).toBe("");
    expect(result.text).toContain("next steps:");
    expect(result.text).toContain("te ui");
    expect(result.text).toContain("te run --ws public_robotics_kit");

    const name = "public_robotics_kit";
    expect(registry(home).workspaces[name]?.root).toBe(target);
    const config = workspaceConfig(target);
    expect(config).toMatchObject({
      name,
      prefix: "PU",
      mode: "overlay",
      commit: false,
      packs: ["teamengage", "apps"],
    });
    expect(config.domains["good-first"]).toBeTruthy();
    expect(config.ignore).toEqual(
      expect.arrayContaining(["AGENTS.md", "README.md", "seeds/**", "lessons/**"]),
    );
    expect(config.kit).toMatchObject({
      source: out,
      kit_version: 7,
      format_version: 1,
      title: "Public Robotics Kit",
    });

    expect(existsSync(join(target, "apps", "public-tool.app.md"))).toBe(true);
    expect(existsSync(join(target, "skills", "public-skill", "SKILL.md"))).toBe(true);
    expect(lstatSync(join(target, ".claude", "skills", "public-skill")).isSymbolicLink()).toBe(
      true,
    );
    expect(readFileSync(join(target, "skills", "public-skill", "SKILL.md"), "utf8")).toContain(
      "status: done",
    );

    const itemFile = join(target, ".teamengage", "items", "PU", "PU-0001.md");
    expect(existsSync(itemFile)).toBe(true);
    const item = readFileSync(itemFile, "utf8");
    expect(item).toContain("status: draft");
    expect(item).toContain("domains: [good-first]");
    expect(item).toContain("source: TASK-01-open-the-example-module.md");

    const taskFile = readFileSync(join(target, "TASK-01-open-the-example-module.md"), "utf8");
    expect(taskFile).toContain("te: PU-0001");
    expect(taskFile).toContain("# Open the example module");
    expect(taskFile).toContain(
      "**Touches:** teamengage: src/core/kit/**; teamengage: test/kit-export.test.ts",
    );
    expect(taskFile).toContain("Make the example module ready for a new contributor.");
    expect(taskFile).toContain("- [ ] The public example builds.");
    expect(readFileSync(join(target, "seeds", "open-the-example-module.md"), "utf8")).not.toContain(
      "te:",
    );

    const scan = await scanTaskTree(target, config.ignore);
    expect(scan.untracked).toEqual([]);

    const skills = await captureOutput(() => skillsCmd(["--ws", name], home));
    expect(skills.code).toBe(0);
    expect(skills.text).toContain(`public-skill[ws:${name}]:linked`);

    const listed = await listWithDaemon(home, target, name);
    expect(listed.code).toBe(0);
    expect(listed.text).toContain("PU-0001");
    expect(listed.text).toContain("Open the example module");
    expect(listed.text).toContain("draft");
  }, 30_000);

  it("converts --name My_Kit to the lowercase workspace name my_kit", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    const target = join(base, "named-import");

    const result = await captureOutput(() =>
      initCmd(["--from", out, "--root", target, "--name", "My_Kit"], home),
    );

    expect(result.code).toBe(0);
    expect(registry(home).workspaces.my_kit?.root).toBe(target);
    expect(registry(home).workspaces.My_Kit).toBeUndefined();
    expect(workspaceConfig(target).name).toBe("my_kit");
    expect(result.text).toContain("workspace 'my_kit'");
  });

  it("refuses an unknown format_version and names the supported version", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    const manifestPath = join(out, "kit.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.format_version = 999;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const target = join(base, "refused");

    const result = await captureOutput(() => initCmd(["--from", out, "--root", target], home));

    expect(result.code).toBe(1);
    expect(result.error).toContain("format_version 999");
    expect(result.error).toContain("supported format_version: 1");
    expect(existsSync(target)).toBe(false);
    expect(registry(home).workspaces.public_robotics_kit).toBeUndefined();
  });

  it("refuses a repeated workspace name and writes nothing for the second import", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    const firstTarget = join(base, "first");
    const secondTarget = join(base, "second");
    const first = await captureOutput(() =>
      initCmd(["--from", out, "--root", firstTarget, "--name", "Repeated_Kit"], home),
    );
    expect(first.code).toBe(0);

    const second = await captureOutput(() =>
      initCmd(["--from", out, "--root", secondTarget, "--name", "repeated_kit"], home),
    );

    expect(second.code).toBe(1);
    expect(second.error).toContain("already registered");
    expect(existsSync(secondTarget)).toBe(false);
    expect(registry(home).workspaces.repeated_kit?.root).toBe(firstTarget);
    expect(readdirSync(join(firstTarget, ".teamengage", "items", "RE"))).toEqual(["RE-0001.md"]);
  });

  it("clones a git kit source instead of copying its untracked files", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    gitInit(out);
    writeFileSync(join(out, "untracked-private-note.md"), "# private\n");
    const target = join(base, "from-git");

    const result = await captureOutput(() => initCmd(["--from", out, "--root", target], home));

    expect(result.code).toBe(0);
    expect(existsSync(join(target, ".git"))).toBe(true);
    expect(existsSync(join(target, "untracked-private-note.md"))).toBe(false);
    expect(workspaceConfig(target).kit.source).toBe(out);
  });

  it("installs exported lessons as the workspace's live domain lessons", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    mkdirSync(join(out, "lessons"), { recursive: true });
    const lesson = "# lessons — #teamengage\n\n- Read the App card before the first edit.\n";
    writeFileSync(join(out, "lessons", "teamengage.md"), lesson);
    const manifestPath = join(out, "kit.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.lessons = ["lessons/teamengage.md"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const target = join(base, "lessons-import");

    const result = await captureOutput(() => initCmd(["--from", out, "--root", target], home));

    expect(result.code).toBe(0);
    expect(readFileSync(join(target, ".teamengage", "lessons", "teamengage.md"), "utf8")).toBe(
      lesson,
    );
  });

  it("refuses an incomplete kit export", async () => {
    const base = fixture();
    const { home, out } = await exportFixture(base);
    writeFileSync(join(out, "INCOMPLETE"), "leak gate hit\n");
    const target = join(base, "incomplete-import");

    const result = await captureOutput(() => initCmd(["--from", out, "--root", target], home));

    expect(result.code).toBe(1);
    expect(result.error).toContain("incomplete");
    expect(existsSync(target)).toBe(false);
  });
});

describe("kit seed parsing", () => {
  it("parses a seed item into propose fields", () => {
    const seed = parseKitSeed(
      "# Open the example module\n\n**Touches:** teamengage: src/a.ts; teamengage: test/a.test.ts\n\n## Summary\nMake it ready.\n\n## Acceptance\n- [ ] It builds.\n- [ ] It is documented.\n",
    );
    expect(seed).toEqual({
      path: "seed item",
      title: "Open the example module",
      touches: ["teamengage: src/a.ts", "teamengage: test/a.test.ts"],
      summary: "Make it ready.",
      acceptance: ["It builds.", "It is documented."],
    });
  });

  it("keeps empty seed sections empty, as the export contract writes them", () => {
    const seed = parseKitSeed("# Sparse seed\n\n**Touches:**\n\n## Summary\n\n## Acceptance\n");
    expect(seed.summary).toBe("");
    expect(seed.acceptance).toEqual([]);
  });
});
