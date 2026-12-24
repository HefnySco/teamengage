import { describe, it, expect, afterEach } from "vitest";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { kitCmd } from "../src/cli/commands/kit.js";

/**
 * TEO-0030: te kit export — the public copy is allowlisted, URL-mapped and
 * leak-gated before it may be published.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixtures", "kit");
const dirs: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-kit-export-"));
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

function writeWorkspace(base: string): { root: string; home: string; out: string } {
  const root = join(base, "workspace");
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

function runExport(home: string, out: string, workspace = "kit-fixture") {
  return captureOutput(() => kitCmd(["export", "--ws", workspace, "--out", out], home));
}

describe("te kit export", () => {
  it("exports only the allowlisted parts of the fixture workspace", async () => {
    const base = fixture();
    const { root, home, out } = writeWorkspace(base);

    const result = await runExport(home, out);

    expect(result.code).toBe(0);
    expect(result.error).toBe("");
    expect(readdirSync(join(out, "apps"))).toEqual(["public-tool.app.md"]);
    const app = readFileSync(join(out, "apps", "public-tool.app.md"), "utf8");
    for (const field of [
      "id",
      "title",
      "kind",
      "status",
      "domains",
      "build",
      "run",
      "aliases",
      "skill",
      "repo",
    ]) {
      expect(app).toMatch(new RegExp(`^${field}:`, "m"));
    }
    expect(app).toContain("repo: https://github.com/DroneEngage/camera.git");
    expect(app).not.toContain("public_repo");
    expect(app).not.toContain("cwd:");
    expect(app).not.toContain("links:");
    expect(app).not.toContain("machines:");
    expect(app).not.toContain("deploy_targets:");
    expect(app).not.toContain("apps-from-repos");
    expect(app).not.toContain("builder");
    expect(app).toContain("## Verification");

    expect(readdirSync(join(out, "skills"))).toEqual(["public-skill"]);
    const skill = readFileSync(join(out, "skills", "public-skill", "SKILL.md"), "utf8");
    expect(skill).toContain("Use the public build and run the public tests.");
    expect(skill).not.toContain("private setup");
    expect(existsSync(join(out, "skills", "public-skill", "SKILL.public.md"))).toBe(false);
    expect(readFileSync(join(out, "skills", "public-skill", "reference.md"), "utf8")).toContain(
      "https://github.com/DroneEngage/camera.git",
    );

    expect(readdirSync(join(out, "seeds"))).toEqual(["open-the-example-module.md"]);
    const seed = readFileSync(join(out, "seeds", "open-the-example-module.md"), "utf8");
    expect(seed).toContain("# Open the example module");
    expect(seed).toContain(
      "**Touches:** teamengage: src/core/kit/**; teamengage: test/kit-export.test.ts",
    );
    expect(seed).toContain("## Summary\nMake the example module ready for a new contributor.");
    expect(seed).toContain("- [ ] The public example builds.");
    expect(seed).not.toContain("te:");
    expect(seed).not.toContain("## Notes");
    expect(seed).not.toContain("## Log");
    expect(seed).not.toContain("claimed");
    expect(seed).not.toContain("Private note");

    expect(existsSync(join(out, "machines"))).toBe(false);
    expect(readdirSync(out).some((name) => name.startsWith("DISC"))).toBe(false);
    expect(readFileSync(join(out, "AGENTS.md"), "utf8")).toContain("TeamEngage agent protocol");
    expect(readFileSync(join(out, "domains.yaml"), "utf8")).toContain("good-first:");
    expect(existsSync(join(out, "lessons"))).toBe(false);

    expect(existsSync(join(root, "machines", "builder.machine.md"))).toBe(true);
    expect(existsSync(join(root, "DISC-01-private-discussion.md"))).toBe(true);
    expect(readFileSync(join(root, "kit.yaml"), "utf8")).toContain("private_markers");
  });

  it("writes kit.json with the format and kit versions", async () => {
    const base = fixture();
    const { home, out } = writeWorkspace(base);

    const result = await runExport(home, out);

    expect(result.code).toBe(0);
    const manifest = JSON.parse(readFileSync(join(out, "kit.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest).toMatchObject({
      format_version: 1,
      kit_version: 7,
      title: "Public Robotics Kit",
      author: "Example Author",
      author_url: "https://example.com/author",
      license: "MIT",
      complete: true,
      apps: ["apps/public-tool.app.md"],
      skills: ["skills/public-skill"],
      seed_items: ["seeds/open-the-example-module.md"],
      domains: "domains.yaml",
      lessons: [],
    });
  });

  it("writes the README author, import command and badge only when badge is true", async () => {
    const withBadge = fixture();
    const first = writeWorkspace(withBadge);
    const firstResult = await runExport(first.home, first.out);
    expect(firstResult.code).toBe(0);
    const readme = readFileSync(join(first.out, "README.md"), "utf8");
    expect(readme).toContain("# Public Robotics Kit");
    expect(readme).toContain("Author: [Example Author](https://example.com/author)");
    expect(readme).toContain("te init --from <kit-git-url>");
    expect(readme).toContain("Built with TeamEngage");

    const withoutBadge = fixture();
    const second = writeWorkspace(withoutBadge);
    const kitFile = join(second.root, "kit.yaml");
    writeFileSync(
      join(second.root, "kit.yaml"),
      readFileSync(kitFile, "utf8").replace("badge: true", "badge: false"),
    );
    const secondResult = await runExport(second.home, second.out);
    expect(secondResult.code).toBe(0);
    expect(readFileSync(join(second.out, "README.md"), "utf8")).not.toContain(
      "Built with TeamEngage",
    );
  });

  it("copies lessons only when include_lessons is true and strips their provenance", async () => {
    const base = fixture();
    const { root, home, out } = writeWorkspace(base);
    const kitFile = join(root, "kit.yaml");
    writeFileSync(
      kitFile,
      readFileSync(kitFile, "utf8").replace("include_lessons: false", "include_lessons: true"),
    );
    mkdirSync(join(root, ".teamengage", "lessons"), { recursive: true });
    writeFileSync(
      join(root, ".teamengage", "lessons", "teamengage.md"),
      "# lessons — #teamengage\n\n" +
        "- 2026-12-24 devin@builder#aaaa — Check the public export first. <!-- te:rec 2026-12-24T00:00:00Z devin@builder#aaaa builder item:KT-0001 -->\n",
    );

    const result = await runExport(home, out);

    expect(result.code).toBe(0);
    const lesson = readFileSync(join(out, "lessons", "teamengage.md"), "utf8");
    expect(lesson).toContain("- Check the public export first.");
    expect(lesson).not.toContain("builder");
    expect(lesson).not.toContain("devin@");
    expect(lesson).not.toContain("te:rec");
    expect(lesson).not.toContain("KT-0001");
    const manifest = JSON.parse(readFileSync(join(out, "kit.json"), "utf8")) as {
      lessons: string[];
    };
    expect(manifest.lessons).toEqual(["lessons/teamengage.md"]);
  });

  it("prints a leak hit, exits 1 and marks the output incomplete", async () => {
    const base = fixture();
    const { root, home, out } = writeWorkspace(base);
    const publicSkill = join(root, "skills", "public-skill", "SKILL.public.md");
    writeFileSync(publicSkill, `${readFileSync(publicSkill, "utf8")}Use rpi5.local for setup.\n`);

    const result = await runExport(home, out);

    expect(result.code).toBe(1);
    expect(result.text).toContain("skills/public-skill/SKILL.md:9:local_host");
    expect(result.error).toContain("output is incomplete");
    expect(existsSync(join(out, "INCOMPLETE"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(out, "kit.json"), "utf8")) as {
      complete: boolean;
    };
    expect(manifest.complete).toBe(false);
    expect(readFileSync(join(root, "skills", "public-skill", "SKILL.public.md"), "utf8")).toContain(
      "rpi5.local",
    );
  });

  it("never calls git, even when a fake git is first on PATH", async () => {
    const base = fixture();
    const { home, out } = writeWorkspace(base);
    const bin = join(base, "bin");
    const gitLog = join(base, "git-called.log");
    mkdirSync(bin, { recursive: true });
    const fakeGit = join(bin, "git");
    writeFileSync(fakeGit, '#!/bin/sh\necho "$@" >> "$TE_FAKE_GIT_LOG"\nexit 0\n');
    chmodSync(fakeGit, 0o755);
    const oldPath = process.env.PATH;
    const oldLog = process.env.TE_FAKE_GIT_LOG;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    process.env.TE_FAKE_GIT_LOG = gitLog;
    try {
      const result = await runExport(home, out);
      expect(result.code).toBe(0);
    } finally {
      process.env.PATH = oldPath;
      if (oldLog === undefined) delete process.env.TE_FAKE_GIT_LOG;
      else process.env.TE_FAKE_GIT_LOG = oldLog;
    }

    expect(existsSync(gitLog)).toBe(false);
  });

  it("accepts a workspace name in any case and refuses a non-empty output folder", async () => {
    const base = fixture();
    const { home, out } = writeWorkspace(base);

    const result = await runExport(home, out, "KIT-FIXTURE");
    expect(result.code).toBe(0);

    const second = fixture();
    const other = writeWorkspace(second);
    mkdirSync(other.out, { recursive: true });
    writeFileSync(join(other.out, "already-here"), "x");
    const refused = await runExport(other.home, other.out);
    expect(refused.code).toBe(2);
    expect(refused.error).toContain("output folder is not empty");
  });

  it("passes the kit.json manifest strings through url_map", async () => {
    const base = fixture();
    const { root, home, out } = writeWorkspace(base);
    const kitFile = join(root, "kit.yaml");
    writeFileSync(
      kitFile,
      readFileSync(kitFile, "utf8").replace(
        "author_url: https://example.com/author",
        "author_url: git@github.com:HefnySco/prv_team",
      ),
    );

    const result = await runExport(home, out);

    expect(result.code).toBe(0);
    const manifestText = readFileSync(join(out, "kit.json"), "utf8");
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;
    expect(manifest.author_url).toBe("https://github.com/DroneEngage/team");
    expect(manifestText).not.toContain("prv_");
    expect(readFileSync(join(out, "README.md"), "utf8")).toContain(
      "Author: [Example Author](https://github.com/DroneEngage/team)",
    );
  });

  it("does not export an item on a terminal status as a seed", async () => {
    const base = fixture();
    const { root, home, out } = writeWorkspace(base);
    const itemFile = join(root, ".teamengage", "items", "KT", "KT-0002.md");
    writeFileSync(
      itemFile,
      readFileSync(itemFile, "utf8")
        .replace("status: ready", "status: done")
        .replace("domains: [teamengage]", "domains: [teamengage, good-first]"),
    );

    const result = await runExport(home, out);

    expect(result.code).toBe(0);
    expect(readdirSync(join(out, "seeds"))).toEqual(["open-the-example-module.md"]);
    const manifest = JSON.parse(readFileSync(join(out, "kit.json"), "utf8")) as {
      seed_items: string[];
    };
    expect(manifest.seed_items).toEqual(["seeds/open-the-example-module.md"]);
  });
});
