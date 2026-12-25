import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import YAML from "yaml";
import { stripFrontmatter, taskFileTitle } from "../files/source.js";
import { KIT_FORMAT_VERSION, KIT_INCOMPLETE_FILE } from "./export.js";

/**
 * Contributor Kit import (TEO-0031). A kit is cloned or copied once into a
 * temporary folder, validated against kit.json, and only then written into
 * the new workspace root. The importer trusts no path in the manifest:
 * every entry must stay inside the kit folder.
 */

export interface ContributorKitManifest {
  format_version: number;
  kit_version: number;
  title: string;
  author?: string;
  author_url?: string;
  license?: string;
  complete: boolean;
  apps: string[];
  skills: string[];
  seed_items: string[];
  domains: string;
  lessons: string[];
}

export interface ContributorKitSeed {
  path: string;
  title: string;
  touches: string[];
  summary: string;
  acceptance: string[];
}

export interface ContributorKitData {
  dir: string;
  /** The source update commands remember: the URL as given, or the absolute local folder. */
  source: string;
  manifest: ContributorKitManifest;
  domains: Record<string, unknown>;
  seeds: ContributorKitSeed[];
  cleanup: () => void;
}

function stringList(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || entry.trim() === "")
  ) {
    throw new Error(`kit.json field '${field}' must be a list of strings`);
  }
  return value as string[];
}

function manifestFrom(raw: unknown): ContributorKitManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("kit.json must contain one object");
  }
  const data = raw as Record<string, unknown>;
  const formatVersion = data.format_version;
  if (!Number.isInteger(formatVersion)) {
    throw new Error("kit.json field 'format_version' must be an integer");
  }
  if (formatVersion !== KIT_FORMAT_VERSION) {
    throw new Error(
      `kit.json format_version ${formatVersion} is not supported — supported format_version: ${KIT_FORMAT_VERSION}`,
    );
  }
  if (!Number.isInteger(data.kit_version) || (data.kit_version as number) < 1) {
    throw new Error("kit.json field 'kit_version' must be a positive integer");
  }
  if (typeof data.title !== "string" || data.title.trim() === "") {
    throw new Error("kit.json field 'title' must be a non-empty string");
  }
  if (typeof data.complete !== "boolean") {
    throw new Error("kit.json field 'complete' must be a boolean");
  }
  if (typeof data.domains !== "string" || data.domains.trim() === "") {
    throw new Error("kit.json field 'domains' must be a non-empty string");
  }
  return {
    format_version: formatVersion as number,
    kit_version: data.kit_version as number,
    title: data.title.trim(),
    ...(typeof data.author === "string" ? { author: data.author } : {}),
    ...(typeof data.author_url === "string" ? { author_url: data.author_url } : {}),
    ...(typeof data.license === "string" ? { license: data.license } : {}),
    complete: data.complete,
    apps: stringList(data.apps, "apps"),
    skills: stringList(data.skills, "skills"),
    seed_items: stringList(data.seed_items, "seed_items"),
    domains: data.domains,
    lessons: stringList(data.lessons, "lessons"),
  };
}

function kitPath(dir: string, path: string): string {
  if (isAbsolute(path) || path.split(/[\\/]+/).includes("..")) {
    throw new Error(`kit.json path '${path}' leaves the kit folder`);
  }
  const absolute = resolve(dir, path);
  const root = resolve(dir);
  if (!absolute.startsWith(root + sep)) {
    throw new Error(`kit.json path '${path}' leaves the kit folder`);
  }
  return absolute;
}

function seedSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let heading: string | undefined;
  let body: string[] = [];
  const flush = () => {
    if (heading !== undefined) sections.set(heading, body.join("\n").trim());
  };
  for (const line of stripFrontmatter(text).split(/\r?\n/)) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      heading = match[1].trim().toLowerCase();
      body = [];
    } else if (heading !== undefined) {
      body.push(line);
    }
  }
  flush();
  return sections;
}

function acceptanceItems(body: string): string[] {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const bullets = lines
    .map((line) => /^-\s*(?:\[[ xX]\]\s*)?(.+?)\s*$/.exec(line)?.[1])
    .filter((line): line is string => line !== undefined && line !== "");
  return bullets.length ? bullets : lines;
}

/** Parse one exported seed item into the fields a propose write needs. */
export function parseKitSeed(text: string, path = "seed item"): ContributorKitSeed {
  const title = taskFileTitle(text);
  if (!title) throw new Error(`${path}: seed item has no '# <title>' heading`);
  const touchesText = /^\*\*Touches:\*\*\s*(.*?)\s*$/im.exec(stripFrontmatter(text))?.[1] ?? "";
  const touches = touchesText
    .split(";")
    .map((touch) => touch.trim())
    .filter(Boolean);
  const sections = seedSections(text);
  const summary = sections.get("summary") ?? "";
  const acceptance = acceptanceItems(sections.get("acceptance") ?? "");
  return { path, title, touches, summary, acceptance };
}

function readManifest(dir: string): ContributorKitManifest {
  const file = join(dir, "kit.json");
  if (!existsSync(file))
    throw new Error("kit.json not found — this is not a Contributor Kit export");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`kit.json is not valid JSON: ${(error as Error).message}`);
  }
  const manifest = manifestFrom(raw);
  if (!manifest.complete || existsSync(join(dir, KIT_INCOMPLETE_FILE))) {
    throw new Error("the kit is incomplete — its export leak gate did not pass");
  }
  return manifest;
}

function readDomains(dir: string, manifest: ContributorKitManifest): Record<string, unknown> {
  const file = kitPath(dir, manifest.domains);
  if (!existsSync(file)) throw new Error(`${manifest.domains}: kit domain file not found`);
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${manifest.domains}: invalid YAML: ${(error as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${manifest.domains}: expected one object with a top-level 'domains' key`);
  }
  const domains = (raw as Record<string, unknown>).domains;
  if (domains === undefined || domains === null) return {};
  if (typeof domains !== "object" || Array.isArray(domains)) {
    throw new Error(`${manifest.domains}: 'domains' must be a mapping`);
  }
  return domains as Record<string, unknown>;
}

/** Validate kit.json and every file it names; parse the seed items. */
export function readContributorKit(
  dir: string,
): Omit<ContributorKitData, "dir" | "source" | "cleanup"> {
  const manifest = readManifest(dir);
  for (const app of manifest.apps) {
    if (!existsSync(kitPath(dir, app))) throw new Error(`${app}: kit App card not found`);
  }
  for (const skill of manifest.skills) {
    const folder = kitPath(dir, skill);
    if (!existsSync(folder) || !statSync(folder).isDirectory()) {
      throw new Error(`${skill}: kit skill folder not found`);
    }
    if (!existsSync(join(folder, "SKILL.md")))
      throw new Error(`${skill}: kit skill has no SKILL.md`);
  }
  for (const lesson of manifest.lessons) {
    if (!existsSync(kitPath(dir, lesson))) throw new Error(`${lesson}: kit lesson file not found`);
  }
  const domains = readDomains(dir, manifest);
  const seeds = manifest.seed_items.map((path) => {
    const file = kitPath(dir, path);
    if (!existsSync(file)) throw new Error(`${path}: kit seed item not found`);
    return parseKitSeed(readFileSync(file, "utf8"), path);
  });
  return { manifest, domains, seeds };
}

function cloneFailure(error: unknown): string {
  const record = error as { stderr?: Buffer | string; message?: string };
  const stderr =
    typeof record.stderr === "string" ? record.stderr : record.stderr?.toString("utf8");
  return (stderr || record.message || String(error))
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-2)
    .join(" — ");
}

function gitClone(source: string, target: string): void {
  try {
    execFileSync("git", ["clone", "--quiet", "--", source, target], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    throw new Error(`git clone failed for '${source}': ${cloneFailure(error)}`);
  }
}

/**
 * Materialize and validate a kit source. A folder with git metadata is
 * cloned, so untracked private files never cross into the import; a plain
 * folder is copied; every other source is passed to git clone as a URL.
 */
export function loadContributorKit(source: string): ContributorKitData {
  const parent = mkdtempSync(join(tmpdir(), "te-kit-import-"));
  const dir = join(parent, "kit");
  let rememberedSource = source;
  try {
    const local = resolve(source);
    if (existsSync(local)) {
      if (!statSync(local).isDirectory()) throw new Error(`kit source '${source}' is not a folder`);
      rememberedSource = local;
      if (existsSync(join(local, ".git"))) gitClone(local, dir);
      else cpSync(local, dir, { recursive: true, dereference: false, verbatimSymlinks: true });
    } else {
      if (/^(?:\.{1,2}[\\/]|[\\/]|~)/.test(source))
        throw new Error(`kit folder '${source}' not found`);
      gitClone(source, dir);
    }
    const kit = readContributorKit(dir);
    return {
      ...kit,
      dir,
      source: rememberedSource,
      cleanup: () => rmSync(parent, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Workspace names are lowercase machine names. Case converts silently;
 * whitespace and punctuation collapse to underscores. A name that still
 * cannot start with a lowercase letter is the caller's input error.
 */
export function kitWorkspaceName(raw: string): string {
  const converted = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[-_]+|[-_]+$/g, "");
  if (!/^[a-z][a-z0-9_-]*$/.test(converted)) {
    throw new Error(
      `workspace name '${raw}' cannot become a valid lowercase workspace name — pass --name <name>`,
    );
  }
  return converted;
}

/**
 * An imported kit skill is active on arrival: the import is the owner's
 * activation act. The workspace-skill lifecycle persists exactly one line —
 * the frontmatter status — so this writes `status: done` and no other byte.
 * Without it the type's initial draft status reads as never active, and the
 * workspace skill installer keeps the link away (TE-0818).
 */
export function activateKitSkills(root: string, kit: ContributorKitData): void {
  for (const skill of kit.manifest.skills) {
    const file = join(root, skill, "SKILL.md");
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) {
      writeFileSync(file, `---\nstatus: done\n---\n\n${text}`);
      continue;
    }
    const lines = match[1].split(/\r?\n/);
    const index = lines.findIndex((line) => /^status\s*:/.test(line));
    if (index === -1) lines.push("status: done");
    else lines[index] = "status: done";
    writeFileSync(file, `---\n${lines.join("\n")}\n---\n${text.slice(match[0].length)}`);
  }
}
