import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";

/**
 * TEO-0028: the workspace skill loader the validator and the Contributor
 * Kit share. It scans `<task folder>/skills/<name>/SKILL.md`, reads the
 * frontmatter once, and exposes the export allowlist mark. A missing or
 * unparsable SKILL.md still yields the folder entry — validation owns the
 * finding, the loader never refuses the workspace.
 */
export interface WorkspaceSkillEntry {
  /** the folder name */
  name: string;
  /** the skill folder itself */
  dir: string;
  /** the SKILL.md path when it exists */
  skillFile?: string;
  /** parsed frontmatter — empty when the file or the frontmatter is absent */
  frontmatter: Record<string, unknown>;
  /** the Contributor Kit allowlist mark — only a boolean true counts */
  public: boolean;
}

/** The frontmatter map of a SKILL.md — {} when absent or unparsable. */
export function skillFrontmatter(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  try {
    const parsed = YAML.parse(match[1]) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Every workspace skill folder under `<task folder>/skills/`, sorted by folder name. */
export function workspaceSkillEntries(taskRoot: string): WorkspaceSkillEntry[] {
  const root = join(taskRoot, "skills");
  if (!existsSync(root) || !statSync(root).isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(root, entry.name);
      const skillFile = join(dir, "SKILL.md");
      const hasFile = existsSync(skillFile);
      let frontmatter: Record<string, unknown> = {};
      if (hasFile) {
        try {
          frontmatter = skillFrontmatter(readFileSync(skillFile, "utf8"));
        } catch {
          // validation reports the missing name and description below
        }
      }
      return {
        name: entry.name,
        dir,
        ...(hasFile ? { skillFile } : {}),
        frontmatter,
        public: frontmatter.public === true,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
