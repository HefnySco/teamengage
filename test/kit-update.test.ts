import { describe, it, expect, afterEach } from "vitest";
import {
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
import YAML from "yaml";
import { initCmd } from "../src/cli/commands/init.js";
import { kitCmd } from "../src/cli/commands/kit.js";
import { kitBehindLine, mergeKitAppCard } from "../src/core/kit/update.js";

/**
 * TEO-0032: te kit update — a newer kit version merges into the imported
 * workspace: new App cards arrive, kit-owned card fields update, skills
 * refresh under the contributor's lifecycle status, new seeds become
 * drafts, and everything the contributor owns stays byte-for-byte.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixtures", "kit");
const dirs: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-kit-update-"));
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

/** Export the fixture workspace and import the kit once — the shared base state. */
async function importedWorkspace(
  base: string,
): Promise<{ home: string; out: string; target: string; name: string }> {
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
  const exported = await captureOutput(() =>
    kitCmd(["export", "--ws", "kit-fixture", "--out", out], home),
  );
  expect(exported.code).toBe(0);
  const target = join(base, "imported");
  const imported = await captureOutput(() => initCmd(["--from", out, "--root", target], home));
  expect(imported.code).toBe(0);
  return { home, out, target, name: "public_robotics_kit" };
}

function manifest(out: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(out, "kit.json"), "utf8")) as Record<string, unknown>;
}

function writeManifest(out: string, data: Record<string, unknown>): void {
  writeFileSync(join(out, "kit.json"), `${JSON.stringify(data, null, 2)}\n`);
}

/** The owner publishes a newer kit: bump kit_version and apply the edits. */
function publishNewer(out: string, edits: (data: Record<string, unknown>) => void): void {
  const data = manifest(out);
  data.kit_version = (data.kit_version as number) + 1;
  edits(data);
  writeManifest(out, data);
}

describe("te kit update", () => {
  it("adds a new stub App and updates kit fields while the contributor's edits stay", async () => {
    const base = fixture();
    const { home, out, target, name } = await importedWorkspace(base);

    // the contributor edits the imported card: a frontmatter field the kit
    // does not carry, plus a body line
    const cardPath = join(target, "apps", "public-tool.app.md");
    const card = readFileSync(cardPath, "utf8");
    writeFileSync(
      cardPath,
      card.replace("repo:", "owner: contributor\nrepo:").replace(
        "## Purpose",
        "## Local Notes\n\nMy private note.\n\n## Purpose",
      ),
    );
    // the contributor's own task file
    const ownTask = join(target, "TASK-09-my-own-work.md");
    writeFileSync(ownTask, "---\nte: PU-0009\n---\n# My own work\n");
    const ownTaskBytes = readFileSync(ownTask, "utf8");

    publishNewer(out, (data) => {
      // the kit adds a stub App
      writeFileSync(
        join(out, "apps", "vision-module.app.md"),
        "---\nid: vision-module\ntitle: Vision Module\nstatus: stub\nkind: module\n---\n\n# Vision Module\n",
      );
      (data.apps as string[]).push("apps/vision-module.app.md");
      // the kit updates a field of the card it owns
      const kitCard = join(out, "apps", "public-tool.app.md");
      writeFileSync(
        kitCard,
        readFileSync(kitCard, "utf8").replace("npm run build", "npm run build:public"),
      );
    });

    const result = await captureOutput(() => kitCmd(["update", "--ws", name], home));

    expect(result.code).toBe(0);
    expect(result.error).toBe("");
    expect(result.text).toContain("kit_version 8");
    expect(result.text).toContain("new App cards: apps/vision-module.app.md");

    // the new App arrived
    expect(existsSync(join(target, "apps", "vision-module.app.md"))).toBe(true);
    // the kit field updated, the contributor's field and body stayed
    const merged = readFileSync(cardPath, "utf8");
    expect(merged).toContain("build: npm run build:public");
    expect(merged).toContain("owner: contributor");
    expect(merged).toContain("My private note.");
    // the contributor's own task is byte-for-byte unchanged
    expect(readFileSync(ownTask, "utf8")).toBe(ownTaskBytes);
    // the workspace kit record moved
    const config = YAML.parse(
      readFileSync(join(target, ".teamengage", "workspace.yaml"), "utf8"),
    ) as Record<string, unknown>;
    expect((config.kit as Record<string, unknown>).kit_version).toBe(8);
  }, 30_000);

  it("proposes only new seeds as drafts and keeps a held skill's status", async () => {
    const base = fixture();
    const { home, out, target, name } = await importedWorkspace(base);

    // the contributor holds the imported skill
    const skillFile = join(target, "skills", "public-skill", "SKILL.md");
    writeFileSync(
      skillFile,
      readFileSync(skillFile, "utf8").replace("status: done", "status: hold"),
    );

    publishNewer(out, (data) => {
      // the kit carries a new seed and a skill text update
      writeFileSync(
        join(out, "seeds", "wire-the-vision-module.md"),
        "# Wire the vision module\n\n**Touches:** teamengage: src/core/kit/**\n\n## Summary\n\nConnect vision.\n\n## Acceptance\n\n- [ ] It runs.\n",
      );
      (data.seed_items as string[]).push("seeds/wire-the-vision-module.md");
      const kitSkill = join(out, "skills", "public-skill", "SKILL.md");
      writeFileSync(
        kitSkill,
        readFileSync(kitSkill, "utf8").replace(
          "Use the public build and run the public tests.",
          "Use the public build, run the public tests, then lint.",
        ),
      );
    });

    const result = await captureOutput(() => kitCmd(["update", "--ws", name], home));

    expect(result.code).toBe(0);
    expect(result.text).toContain("proposed 1 new seed draft");
    // the new seed became a draft item; the import's seed was not re-proposed
    const itemsDir = join(target, ".teamengage", "items", "PU");
    const items = readdirSync(itemsDir).sort();
    expect(items).toHaveLength(2);
    const fresh = readFileSync(join(itemsDir, items[1]), "utf8");
    expect(fresh).toContain("Wire the vision module");
    expect(fresh).toContain("status: draft");
    // the skill text updated but the contributor's hold survived
    const skill = readFileSync(skillFile, "utf8");
    expect(skill).toContain("then lint.");
    expect(skill).toContain("status: hold");
  }, 30_000);

  it("prints up to date and changes nothing at the same kit_version", async () => {
    const base = fixture();
    const { home, target, name } = await importedWorkspace(base);
    const before = readFileSync(join(target, ".teamengage", "workspace.yaml"), "utf8");

    const result = await captureOutput(() => kitCmd(["update", "--ws", name], home));

    expect(result.code).toBe(0);
    expect(result.text).toContain("up to date");
    expect(readFileSync(join(target, ".teamengage", "workspace.yaml"), "utf8")).toBe(before);
  }, 30_000);

  it("refuses an older source version and changes nothing", async () => {
    const base = fixture();
    const { home, out, target, name } = await importedWorkspace(base);
    const data = manifest(out);
    data.kit_version = (data.kit_version as number) - 1;
    writeManifest(out, data);
    const before = readFileSync(join(target, ".teamengage", "workspace.yaml"), "utf8");

    const result = await captureOutput(() => kitCmd(["update", "--ws", name], home));

    expect(result.code).toBe(1);
    expect(result.error).toContain("nothing changed");
    expect(readFileSync(join(target, ".teamengage", "workspace.yaml"), "utf8")).toBe(before);
  }, 30_000);
});

describe("kitBehindLine", () => {
  it("names the line when the local source is newer and stays silent otherwise", async () => {
    const base = fixture();
    const { out, target, name } = await importedWorkspace(base);

    expect(kitBehindLine(target, name)).toBeUndefined();

    publishNewer(out, () => {});
    const line = kitBehindLine(target, name);
    expect(line).toContain("kit behind");
    expect(line).toContain(`te kit update --ws ${name}`);
  }, 30_000);
});

describe("mergeKitAppCard", () => {
  it("updates kit fields and keeps local fields, key order and the body", () => {
    const local =
      "---\nid: a\ntitle: Old\nowner: me\nbuild: old-build\n---\n\n# A\n\nLocal body line.\n";
    const kit = "---\nid: a\ntitle: New\nbuild: new-build\nrun: new-run\n---\n\n# A\n\nKit body.\n";
    const merged = mergeKitAppCard(local, kit);
    expect(merged).toContain("title: New");
    expect(merged).toContain("build: new-build");
    expect(merged).toContain("run: new-run");
    expect(merged).toContain("owner: me");
    expect(merged).toContain("Local body line.");
    expect(merged).not.toContain("Kit body.");
  });
});
