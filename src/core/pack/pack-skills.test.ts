import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { loadPack, packSkills, PackError } from "./load.js";

/**
 * TE-0520: a pack may ship domain skills beside pack.yaml. The loader owns
 * the namespace rule — `<pack>-<name>` only, never a kernel skill name.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const packText = readFileSync(join(repoRoot, "demos", "strategy", "packs", "strategy", "pack.yaml"), "utf8");
const cleanups: string[] = [];

afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePack(name = "strategy"): { root: string; packPath: string; skillsDir: string } {
  const root = mkdtempSync(join(tmpdir(), "te-pack-skills-"));
  cleanups.push(root);
  const packDir = join(root, "packs", name);
  mkdirSync(packDir, { recursive: true });
  const packPath = join(packDir, "pack.yaml");
  writeFileSync(packPath, packText.replace(/^name: strategy$/m, `name: ${name}`));
  return { root, packPath, skillsDir: join(packDir, "skills") };
}

function writeSkill(skillsDir: string, name: string, text = true): string {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  if (text) writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test skill\n---\n`);
  return dir;
}

describe("pack-shipped skills", () => {
  it("loads a pack with a correctly prefixed skill folder", () => {
    const { packPath, skillsDir } = writePack();
    writeSkill(skillsDir, "strategy-ingest");
    const pack = loadPack(packPath, "strategy");
    expect(pack.name).toBe("strategy");
    expect(packSkills(packPath).map((s) => s.name)).toEqual(["strategy-ingest"]);
  });

  it("refuses a skill folder outside the pack namespace", () => {
    const { packPath, skillsDir } = writePack();
    writeSkill(skillsDir, "ingest");
    expect(() => loadPack(packPath, "strategy")).toThrow(PackError);
    expect(() => loadPack(packPath, "strategy")).toThrow(/skill 'ingest' must start with 'strategy-'/);
  });

  it("refuses a skill folder whose name is a kernel skill", () => {
    const { packPath, skillsDir } = writePack("te");
    writeSkill(skillsDir, "te-work");
    expect(() => loadPack(packPath, "te")).toThrow(PackError);
    expect(() => loadPack(packPath, "te")).toThrow(/skill 'te-work' collides with a kernel skill/);
  });

  it("refuses a skill folder with no SKILL.md", () => {
    const { packPath, skillsDir } = writePack();
    writeSkill(skillsDir, "strategy-empty", false);
    expect(() => loadPack(packPath, "strategy")).toThrow(/skill 'strategy-empty' has no SKILL\.md/);
  });
});
