import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import type { LoadedWorkspace } from "../config/config.js";
import { normalizeDomain } from "../domains/domains.js";
import { parseDocFile, parseItemFile } from "../files/markdown.js";
import { liveBody } from "../files/records.js";
import { liveLessonEntriesSync, stripLessonSelector } from "../files/lessons.js";
import { resolveSourceSync, stripFrontmatter, taskFileTitle } from "../files/source.js";
import { agentsMdText, slugify } from "../files/template.js";
import { workspaceSkillEntries } from "../skills/workspace.js";
import {
  KitConfig,
  type KitConfig as KitConfigData,
  type KitUrlMapEntry,
} from "../model/workspace.js";
import { loadWorkspacePacks, statusSpec, typeSpec } from "../pack/load.js";
import { scanLeakGate, type LeakHit } from "./leak-gate.js";

/**
 * Contributor Kit export (TEO-0030): write a new public copy of a workspace
 * from the allowlist. The export never runs git, never changes the source
 * workspace and never carries plans state. Every copied text passes through
 * kit.yaml's url_map, and the finished folder passes through the leak gate.
 */

export const KIT_FORMAT_VERSION = 1;
export const KIT_INCOMPLETE_FILE = "INCOMPLETE";

const DEFAULT_KIT_VERSION = 1;
const LOCAL_AGENT_BASE = "http://127.0.0.1:4747";
const TEAMENGAGE_URL = "https://github.com/HefnySco/teamengage";

export interface KitExportResult {
  /** absolute output folder */
  outDir: string;
  /** false when the leak gate reported hits */
  complete: boolean;
  hits: LeakHit[];
  kitVersion: number;
  apps: string[];
  skills: string[];
  seedItems: string[];
  lessons: string[];
}

interface KitSettings {
  config: KitConfigData;
  kitVersion: number;
}

function firstLine(error: unknown): string {
  return (error as Error).message.split("\n")[0];
}

function loadKitSettings(root: string): KitSettings {
  const file = join(root, "kit.yaml");
  if (!existsSync(file)) {
    return { config: KitConfig.parse({}), kitVersion: DEFAULT_KIT_VERSION };
  }
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`kit.yaml: invalid YAML: ${firstLine(error)}`);
  }
  if (raw === null || raw === undefined) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("kit.yaml: expected a mapping");
  }
  let config: KitConfigData;
  try {
    config = KitConfig.parse(raw);
  } catch (error) {
    throw new Error(`kit.yaml: ${firstLine(error)}`);
  }
  const version = (raw as Record<string, unknown>).kit_version;
  if (version === undefined) return { config, kitVersion: DEFAULT_KIT_VERSION };
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new Error("kit.yaml: kit_version must be a positive integer");
  }
  return { config, kitVersion: version };
}

/** Replace private URL prefixes, longest first so a narrow prefix wins over a wider one. */
function applyUrlMap(text: string, urlMap: KitUrlMapEntry[]): string {
  let out = text;
  for (const entry of [...urlMap].sort((a, b) => b.private.length - a.private.length)) {
    out = out.split(entry.private).join(entry.public);
  }
  return out;
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function prepareOutputFolder(outDir: string): string {
  const out = resolve(outDir);
  if (existsSync(out)) {
    if (!statSync(out).isDirectory()) throw new Error(`output path is not a folder: ${outDir}`);
    if (readdirSync(out).length) throw new Error(`output folder is not empty: ${outDir}`);
  } else {
    mkdirSync(out, { recursive: true });
  }
  return out;
}

function safeFileComponent(name: string): string {
  const clean = [...name]
    .map((char) => (char === "/" || char === "\\" || char.charCodeAt(0) < 32 ? "-" : char))
    .join("");
  return clean && clean !== "." && clean !== ".." ? clean : "item";
}

function writeIncomplete(outDir: string): void {
  writeText(
    join(outDir, KIT_INCOMPLETE_FILE),
    "This Contributor Kit export is incomplete. The leak gate reported hits or the export stopped before the scan finished.\n",
  );
}

function stringField(meta: Record<string, unknown>, key: string): string | undefined {
  const value = meta[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringArrayField(meta: Record<string, unknown>, key: string): string[] | undefined {
  const value = meta[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === "string");
  return strings.length ? strings : undefined;
}

/** Remove the machine matrix the daemon maintains inside an App card. */
function stripAppsFromReposBlocks(body: string): string {
  return body
    .replace(
      /^[ \t]*<!-- apps-from-repos:begin -->[\s\S]*?^[ \t]*<!-- apps-from-repos:end -->[ \t]*(?:\r?\n)?/gm,
      "",
    )
    .replace(/^[ \t]*<!-- apps-from-repos-state:[^\r\n]*-->[ \t]*(?:\r?\n)?/gm, "")
    .replace(/^(?:\r?\n)+/, "")
    .replace(/(?:\r?\n){3,}/g, "\n\n")
    .trimEnd();
}

function exportApps(root: string, outDir: string, urlMap: KitUrlMapEntry[]): string[] {
  const folder = join(root, "apps");
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return [];
  const exported: string[] = [];
  const used = new Set<string>();
  const files = readdirSync(folder)
    .filter((name) => name.endsWith(".app.md"))
    .sort((a, b) => a.localeCompare(b));
  for (const file of files) {
    const path = join(folder, file);
    const text = readFileSync(path, "utf8");
    const parsed = parseDocFile(text, path);
    const meta = parsed.meta;
    if (meta.public !== true) continue;

    const id = stringField(meta, "id") ?? basename(file, ".app.md");
    const frontmatter: Record<string, unknown> = {};
    const putString = (key: string) => {
      const value = stringField(meta, key);
      if (value !== undefined) frontmatter[key] = value;
    };
    const putStrings = (key: string) => {
      const value = stringArrayField(meta, key);
      if (value !== undefined) frontmatter[key] = value;
    };
    frontmatter.id = id;
    putString("title");
    putString("kind");
    putString("status");
    putStrings("domains");
    putString("build");
    putString("run");
    putStrings("aliases");
    putString("skill");
    const repo = stringField(meta, "public_repo") ?? stringField(meta, "repo");
    if (repo !== undefined) frontmatter.repo = repo;

    const fileName = `${safeFileComponent(id)}.app.md`;
    if (used.has(fileName.toLowerCase())) {
      throw new Error(`two public Apps map to the same output file: ${fileName}`);
    }
    used.add(fileName.toLowerCase());
    const body = stripAppsFromReposBlocks(stripFrontmatter(text));
    const card = `---\n${YAML.stringify(frontmatter)}---\n\n${body ? `${body}\n` : ""}`;
    const relativePath = `apps/${fileName}`;
    writeText(join(outDir, relativePath), applyUrlMap(card, urlMap));
    exported.push(relativePath);
  }
  return exported.sort((a, b) => a.localeCompare(b));
}

function looksText(bytes: Buffer): boolean {
  return !bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0);
}

function copyMappedFile(source: string, target: string, urlMap: KitUrlMapEntry[]): void {
  mkdirSync(dirname(target), { recursive: true });
  const bytes = readFileSync(source);
  if (looksText(bytes)) writeFileSync(target, applyUrlMap(bytes.toString("utf8"), urlMap));
  else writeFileSync(target, bytes);
  chmodSync(target, statSync(source).mode & 0o777);
}

function copySkillContents(
  sourceDir: string,
  targetDir: string,
  urlMap: KitUrlMapEntry[],
  root = sourceDir,
): void {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    if (sourceDir === root && (entry.name === "SKILL.md" || entry.name === "SKILL.public.md")) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
    } else if (entry.isDirectory()) {
      copySkillContents(source, target, urlMap, root);
    } else if (entry.isFile()) {
      copyMappedFile(source, target, urlMap);
    }
  }
}

function exportSkills(root: string, outDir: string, urlMap: KitUrlMapEntry[]): string[] {
  const exported: string[] = [];
  for (const skill of workspaceSkillEntries(root)) {
    if (!skill.public || skill.skillFile === undefined) continue;
    const name = safeFileComponent(skill.name);
    const targetDir = join(outDir, "skills", name);
    copySkillContents(skill.dir, targetDir, urlMap);
    const publicVariant = join(skill.dir, "SKILL.public.md");
    const skillSource = existsSync(publicVariant) ? publicVariant : skill.skillFile;
    copyMappedFile(skillSource, join(targetDir, "SKILL.md"), urlMap);
    exported.push(`skills/${name}`);
  }
  return exported.sort((a, b) => a.localeCompare(b));
}

function markdownFilesUnder(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(path);
    }
  };
  walk(dir);
  return out;
}

function sectionMap(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = stripFrontmatter(text).split(/\r?\n/);
  let heading: string | undefined;
  let body: string[] = [];
  const close = () => {
    if (heading !== undefined && !sections.has(heading.toLowerCase())) {
      sections.set(heading.toLowerCase(), body.join("\n").trim());
    }
  };
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      close();
      heading = match[1];
      body = [];
    } else if (heading !== undefined) {
      body.push(line);
    }
  }
  close();
  return sections;
}

function touchesFromText(text: string): string {
  const match = /^\*\*Touches:\*\*\s*(.*?)\s*$/im.exec(stripFrontmatter(text));
  return match?.[1] ?? "";
}

function seedItemText(title: string, touches: string, summary: string, acceptance: string): string {
  return [
    `# ${title}`,
    "",
    `**Touches:**${touches ? ` ${touches}` : ""}`,
    "",
    "## Summary",
    summary,
    "",
    "## Acceptance",
    acceptance,
    "",
  ].join("\n");
}

/**
 * Finished work is never a seed: a status the item's own pack marks terminal
 * keeps the item out. The pack that declares the item's type answers; an
 * unknown type or status falls back to the primary pack and then to keeping
 * the item — the filter only removes work a pack calls finished.
 */
function terminalSeedFilter(plansDir: string): (type: string, status: string) => boolean {
  const registry = loadWorkspacePacks(plansDir);
  const packs = [...registry.packs.values()];
  const primary = registry.packs.get(registry.primary);
  return (type, status) => {
    const owner = packs.find((pack) => typeSpec(pack, type) !== undefined) ?? primary;
    if (owner === undefined) return false;
    return statusSpec(owner, status)?.terminal === true;
  };
}

function exportSeedItems(
  workspace: LoadedWorkspace,
  outDir: string,
  urlMap: KitUrlMapEntry[],
): string[] {
  const itemsDir = join(workspace.plansDir, "items");
  const isTerminal = terminalSeedFilter(workspace.plansDir);
  const candidates: {
    id: string;
    title: string;
    touches: string;
    summary: string;
    acceptance: string;
  }[] = [];
  for (const file of markdownFilesUnder(itemsDir)) {
    const text = readFileSync(file, "utf8");
    let parsed: ReturnType<typeof parseItemFile>;
    try {
      parsed = parseItemFile(text, file);
    } catch (error) {
      throw new Error(
        `${relative(workspace.plansDir, file).split(sep).join("/")}: ${firstLine(error)}`,
      );
    }
    if (!parsed.meta.domains.some((domain) => normalizeDomain(domain) === "good-first")) continue;
    if (isTerminal(parsed.meta.type, parsed.meta.status)) continue;

    const source = resolveSourceSync(workspace.root, parsed.meta.id, parsed.meta.source);
    const contentText = source?.text ?? parsed.raw.body;
    const sections = sectionMap(contentText);
    const title = taskFileTitle(contentText) ?? parsed.meta.title;
    const touches = parsed.meta.touches?.length
      ? parsed.meta.touches.join("; ")
      : touchesFromText(contentText);
    candidates.push({
      id: parsed.meta.id,
      title,
      touches,
      summary: sections.get("summary") ?? "",
      acceptance: sections.get("acceptance") ?? "",
    });
  }
  candidates.sort((a, b) => a.id.localeCompare(b.id));

  const exported: string[] = [];
  const used = new Set<string>();
  for (const item of candidates) {
    const base = slugify(item.title) || "seed-item";
    let name = `${base}.md`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}.md`;
    used.add(name.toLowerCase());
    const relativePath = `seeds/${name}`;
    const text = seedItemText(item.title, item.touches, item.summary, item.acceptance);
    writeText(join(outDir, relativePath), applyUrlMap(text, urlMap));
    exported.push(relativePath);
  }
  return exported;
}

function writeDomains(workspace: LoadedWorkspace, outDir: string, urlMap: KitUrlMapEntry[]): void {
  const text = YAML.stringify({ domains: workspace.config.domains ?? {} });
  writeText(join(outDir, "domains.yaml"), applyUrlMap(text, urlMap));
}

function lessonText(recordBody: string): string {
  let text = stripLessonSelector(recordBody).replace(/^-\s*/, "").trim();
  text = text.replace(/^\S+\s+\S+\s+[—–-]\s+/, "").trim();
  return text;
}

function lessonBullet(text: string): string {
  return `- ${text.replace(/\r?\n/g, "\n  ")}`;
}

function exportLessons(
  workspace: LoadedWorkspace,
  outDir: string,
  urlMap: KitUrlMapEntry[],
): string[] {
  const folder = join(workspace.plansDir, "lessons");
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return [];
  const exported: string[] = [];
  for (const file of readdirSync(folder)
    .filter((name) => name.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b))) {
    const domain = basename(file, ".md");
    const lines = liveLessonEntriesSync(workspace.plansDir, domain)
      .map(({ rec }) => lessonText(liveBody(rec)))
      .filter((text) => text.length > 0);
    if (!lines.length) continue;
    const text = `# lessons — #${domain}\n\n${lines.map(lessonBullet).join("\n")}\n`;
    const relativePath = `lessons/${safeFileComponent(file)}`;
    writeText(join(outDir, relativePath), applyUrlMap(text, urlMap));
    exported.push(relativePath);
  }
  return exported;
}

function renderReadme(config: KitConfigData, title: string, urlMap: KitUrlMapEntry[]): string {
  const author = config.author ?? "the kit owner";
  const authorLine = config.author_url
    ? `Author: [${author}](${config.author_url})`
    : `Author: ${author}`;
  const lines = [
    `# ${title}`,
    "",
    authorLine,
    ...(config.license ? ["", `License: ${config.license}`] : []),
    "",
    "## Import",
    "",
    "Run:",
    "",
    "    te init --from <kit-git-url>",
    "",
    "Replace `<kit-git-url>` with the public git URL of this kit.",
  ];
  if (config.badge) {
    lines.push(
      "",
      `[![Built with TeamEngage](https://img.shields.io/badge/Built%20with-TeamEngage-blue)](${TEAMENGAGE_URL})`,
    );
  }
  return `${applyUrlMap(lines.join("\n"), urlMap)}\n`;
}

interface KitManifest {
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

function writeManifest(outDir: string, manifest: KitManifest): void {
  writeText(join(outDir, "kit.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Write the public copy. `outDir` must be absent or empty; the source
 * workspace is read-only. A leak hit leaves the output for inspection, marks
 * it incomplete and returns the hits to the caller.
 */
export function exportContributorKit(
  workspace: LoadedWorkspace,
  outDir: string,
  opts: { home?: string } = {},
): KitExportResult {
  const settings = loadKitSettings(workspace.root);
  const title = settings.config.title ?? workspace.name;
  const out = prepareOutputFolder(outDir);
  const urlMap = settings.config.url_map;

  let apps: string[] = [];
  let skills: string[] = [];
  let seedItems: string[] = [];
  let lessons: string[] = [];
  // the manifest is exported text like every other output — its strings
  // pass through the same url_map, or a private author/link prefix survives
  // into kit.json and the leak gate stops the export on its own manifest
  const mapped = (value: string): string => applyUrlMap(value, urlMap);
  const manifest: KitManifest = {
    format_version: KIT_FORMAT_VERSION,
    kit_version: settings.kitVersion,
    title: mapped(title),
    ...(settings.config.author ? { author: mapped(settings.config.author) } : {}),
    ...(settings.config.author_url ? { author_url: mapped(settings.config.author_url) } : {}),
    ...(settings.config.license ? { license: mapped(settings.config.license) } : {}),
    complete: true,
    apps,
    skills,
    seed_items: seedItems,
    domains: "domains.yaml",
    lessons,
  };

  try {
    writeText(join(out, "README.md"), renderReadme(settings.config, title, urlMap));
    writeText(join(out, "AGENTS.md"), agentsMdText(LOCAL_AGENT_BASE));
    writeDomains(workspace, out, urlMap);
    apps = exportApps(workspace.root, out, urlMap);
    skills = exportSkills(workspace.root, out, urlMap);
    seedItems = exportSeedItems(workspace, out, urlMap);
    lessons = settings.config.include_lessons ? exportLessons(workspace, out, urlMap) : [];
    manifest.apps = apps;
    manifest.skills = skills;
    manifest.seed_items = seedItems;
    manifest.lessons = lessons;
    writeManifest(out, manifest);
  } catch (error) {
    try {
      writeIncomplete(out);
    } catch {
      // the original error is the useful one
    }
    throw error;
  }

  let hits: LeakHit[];
  try {
    hits = scanLeakGate(out, {
      workspaceDir: workspace.root,
      ...(opts.home === undefined ? {} : { home: opts.home }),
    });
  } catch (error) {
    try {
      manifest.complete = false;
      writeManifest(out, manifest);
      writeIncomplete(out);
    } catch {
      // the scan error is the useful one
    }
    throw error;
  }

  if (hits.length) {
    manifest.complete = false;
    writeManifest(out, manifest);
    writeIncomplete(out);
  }

  return {
    outDir: out,
    complete: hits.length === 0,
    hits,
    kitVersion: settings.kitVersion,
    apps,
    skills,
    seedItems,
    lessons,
  };
}
