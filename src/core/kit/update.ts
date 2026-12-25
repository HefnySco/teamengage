import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { loadContributorKit, activateKitSkills, type ContributorKitData } from "./import.js";

/**
 * Contributor Kit update (TEO-0032). An imported workspace remembers its
 * kit source and kit_version under `kit:` in workspace.yaml. The update
 * materializes the source again and merges the newer kit into the workspace:
 * new App cards arrive whole, cards that came from the kit update only the
 * frontmatter fields the kit owns, kit skills refresh under the contributor's
 * lifecycle status, exported lessons refresh, and new seed items become
 * drafts. Everything else — the contributor's tasks, notes, card bodies and
 * frontmatter fields the kit does not carry — stays byte-for-byte as it was.
 */

/** The frontmatter fields the export writes — the kit owns exactly these on update. */
const KIT_APP_FIELDS = new Set([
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
]);

export interface KitRecord {
  source: string;
  kit_version: number;
  format_version: number;
  title?: string;
}

export interface KitUpdateOutcome {
  state: "updated" | "up_to_date" | "older";
  recorded_version: number;
  source_version: number;
  added_apps: string[];
  updated_apps: string[];
  updated_skills: string[];
  updated_lessons: string[];
  /** parsed seeds no workspace item carries yet — the caller proposes them */
  new_seeds: ContributorKitData["seeds"];
}

function frontmatterParts(text: string): { meta: Record<string, unknown>; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const meta = YAML.parse(match[1]) as unknown;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  return { meta: meta as Record<string, unknown>, body: text.slice(match[0].length) };
}

function serializeCard(meta: Record<string, unknown>, body: string): string {
  const clean = body.replace(/^(?:\r?\n)+/, "");
  return `---\n${YAML.stringify(meta)}---\n\n${clean}`;
}

/**
 * Merge one kit App card into the contributor's card. The kit owns the
 * frontmatter fields it exports; every other key, the key order and the
 * whole body stay the contributor's. A key the kit no longer carries is
 * left alone — removing it would edit a field the contributor may need.
 */
export function mergeKitAppCard(localText: string, kitText: string): string {
  const kit = frontmatterParts(kitText);
  if (!kit) return localText;
  const local = frontmatterParts(localText);
  if (!local) return kitText;
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(local.meta)) {
    merged[key] = key in kit.meta && KIT_APP_FIELDS.has(key) ? kit.meta[key] : value;
  }
  for (const [key, value] of Object.entries(kit.meta)) {
    if (!(key in merged)) merged[key] = value;
  }
  return serializeCard(merged, local.body);
}

/** The workspace.yaml kit record, or undefined when the workspace is no import. */
export function readKitRecord(plansDir: string): KitRecord | undefined {
  const file = join(plansDir, "workspace.yaml");
  if (!existsSync(file)) return undefined;
  const raw = (YAML.parse(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  const kit = raw.kit;
  if (typeof kit !== "object" || kit === null || Array.isArray(kit)) return undefined;
  const record = kit as Record<string, unknown>;
  if (typeof record.source !== "string" || !record.source) return undefined;
  if (!Number.isInteger(record.kit_version)) return undefined;
  return {
    source: record.source,
    kit_version: record.kit_version as number,
    format_version: Number.isInteger(record.format_version) ? (record.format_version as number) : 1,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
  };
}

function writeKitVersion(plansDir: string, version: number): void {
  const file = join(plansDir, "workspace.yaml");
  const raw = (YAML.parse(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  const kit = (raw.kit ?? {}) as Record<string, unknown>;
  kit.kit_version = version;
  raw.kit = kit;
  writeFileSync(file, YAML.stringify(raw));
}

/** Titles every workspace item file carries — the seed dedupe key. */
function existingItemTitles(itemsDir: string): Set<string> {
  const titles = new Set<string>();
  if (!existsSync(itemsDir)) return titles;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".md")) {
        const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(path, "utf8"));
        if (!match) continue;
        const meta = YAML.parse(match[1]) as Record<string, unknown> | null;
        if (meta && typeof meta.title === "string") titles.add(meta.title.trim().toLowerCase());
      }
    }
  };
  walk(itemsDir);
  return titles;
}

/** The frontmatter status line of a SKILL.md — the one lifecycle byte the contributor owns. */
function skillStatus(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"));
  if (!match) return undefined;
  const line = match[1].split(/\r?\n/).find((l) => /^status\s*:/.test(l));
  return line ? /^status\s*:\s*(\S+)/.exec(line)?.[1] : undefined;
}

function writeSkillStatus(file: string, status: string): void {
  const text = readFileSync(file, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return;
  const lines = match[1].split(/\r?\n/);
  const index = lines.findIndex((line) => /^status\s*:/.test(line));
  if (index === -1) lines.push(`status: ${status}`);
  else lines[index] = `status: ${status}`;
  writeFileSync(file, `---\n${lines.join("\n")}\n---\n${text.slice(match[0].length)}`);
}

/**
 * Merge the newer kit into the workspace files: apps, skills and lessons.
 * Seeds are only collected — the store write belongs to the caller. The
 * workspace.yaml kit_version moves last, so a failure midway leaves the
 * record at the version the files actually reached.
 */
export function mergeContributorKit(root: string): KitUpdateOutcome {
  const plansDir = join(root, ".teamengage");
  const record = readKitRecord(plansDir);
  if (!record) {
    throw new Error("this workspace is not a Contributor Kit import — workspace.yaml has no kit record");
  }
  const kit = loadContributorKit(record.source);
  try {
    const source = kit.manifest.kit_version;
    if (source === record.kit_version) {
      return {
        state: "up_to_date",
        recorded_version: record.kit_version,
        source_version: source,
        added_apps: [],
        updated_apps: [],
        updated_skills: [],
        updated_lessons: [],
        new_seeds: [],
      };
    }
    if (source < record.kit_version) {
      return {
        state: "older",
        recorded_version: record.kit_version,
        source_version: source,
        added_apps: [],
        updated_apps: [],
        updated_skills: [],
        updated_lessons: [],
        new_seeds: [],
      };
    }

    const addedApps: string[] = [];
    const updatedApps: string[] = [];
    for (const app of kit.manifest.apps) {
      const sourceFile = join(kit.dir, app);
      const targetFile = join(root, app);
      const kitText = readFileSync(sourceFile, "utf8");
      if (!existsSync(targetFile)) {
        mkdirSync(dirname(targetFile), { recursive: true });
        writeFileSync(targetFile, kitText);
        addedApps.push(app);
        continue;
      }
      const merged = mergeKitAppCard(readFileSync(targetFile, "utf8"), kitText);
      if (merged !== readFileSync(targetFile, "utf8")) {
        writeFileSync(targetFile, merged);
        updatedApps.push(app);
      }
    }

    const updatedSkills: string[] = [];
    const newSkills: string[] = [];
    for (const skill of kit.manifest.skills) {
      const targetDir = join(root, skill);
      const skillFile = join(targetDir, "SKILL.md");
      const isNew = !existsSync(targetDir);
      const keptStatus = isNew ? undefined : skillStatus(skillFile);
      cpSync(join(kit.dir, skill), targetDir, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
      });
      if (keptStatus !== undefined && existsSync(skillFile)) writeSkillStatus(skillFile, keptStatus);
      if (isNew) newSkills.push(skill);
      else updatedSkills.push(skill);
    }
    // the activation act covers new arrivals only — a skill the contributor
    // already holds keeps the status line the merge preserved above
    activateKitSkills(root, {
      ...kit,
      manifest: { ...kit.manifest, skills: newSkills },
    });
    updatedSkills.push(...newSkills);

    const updatedLessons: string[] = [];
    for (const lesson of kit.manifest.lessons) {
      const sourceFile = join(kit.dir, lesson);
      const targetFile = join(plansDir, lesson);
      if (!existsSync(targetFile) || readFileSync(targetFile, "utf8") !== readFileSync(sourceFile, "utf8")) {
        mkdirSync(dirname(targetFile), { recursive: true });
        copyFileSync(sourceFile, targetFile);
        updatedLessons.push(lesson);
      }
    }

    const titles = existingItemTitles(join(plansDir, "items"));
    const newSeeds = kit.seeds.filter((seed) => !titles.has(seed.title.trim().toLowerCase()));

    writeKitVersion(plansDir, source);
    return {
      state: "updated",
      recorded_version: record.kit_version,
      source_version: source,
      added_apps: addedApps,
      updated_apps: updatedApps,
      updated_skills: updatedSkills,
      updated_lessons: updatedLessons,
      new_seeds: newSeeds,
    };
  } finally {
    kit.cleanup();
  }
}

/**
 * The te status line for a workspace whose kit source is a local folder:
 * read the source kit.json straight from disk — never a network call — and
 * report when it carries a newer kit_version. A remote git source answers
 * nothing, because checking it would fetch.
 */
export function kitBehindLine(root: string, name: string): string | undefined {
  const record = readKitRecord(join(root, ".teamengage"));
  if (!record) return undefined;
  const source = resolve(record.source);
  if (!existsSync(source) || !statSync(source).isDirectory()) return undefined;
  const manifestFile = join(source, "kit.json");
  if (!existsSync(manifestFile)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
    const version = manifest.kit_version;
    if (!Number.isInteger(version) || (version as number) <= record.kit_version) return undefined;
    return `kit behind: workspace '${name}' has kit_version ${record.kit_version}, the source carries ${version} — run te kit update --ws ${name}`;
  } catch {
    return undefined;
  }
}
