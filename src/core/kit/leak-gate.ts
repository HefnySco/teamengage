import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { scanSecrets } from "../files/secrets.js";

/**
 * Contributor Kit leak gate (TEO-0029): a deterministic local scan of a
 * folder before it becomes public. It never calls the network and it never
 * prints the matched value — a hit names only file, line and rule.
 *
 * `kit.yaml` and `machines/` are reference inputs when the scanned folder is
 * also the workspace. They define what is private; their own copies are not
 * scan hits. `te kit export` can pass a separate workspaceDir, so an exported
 * copy that wrongly contains those paths is still scanned.
 */

export interface LeakHit {
  /** folder-relative file path, with forward slashes */
  file: string;
  /** 1-based line number */
  line: number;
  /** the rule that matched: ipv4, local_host, home_path, email, github_token, … */
  rule: string;
}

export interface LeakGateOptions {
  /** workspace that supplies kit.yaml and machines/ — defaults to the scanned folder */
  workspaceDir?: string;
}

interface ReferenceData {
  privateMarkers: string[];
  machineIds: string[];
  machineHosts: string[];
}

const LINE_SPLIT = /\r\n|\r|\n|\u2028|\u2029/;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const LOCAL_HOST = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local\b/gi;
const HOME_PATH = /\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A private machine name is a token; dots, underscores and hyphens continue the token. */
const tokenRegex = (text: string): RegExp =>
  new RegExp(`(?<![A-Za-z0-9._-])${escaped(text)}(?![A-Za-z0-9._-])`, "gi");

function documentationIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  return (
    (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) ||
    (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) ||
    (parts[0] === 203 && parts[1] === 0 && parts[2] === 113)
  );
}

function validIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  return (
    parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  );
}

function readKitPrivateMarkers(workspaceDir: string): string[] {
  const file = join(workspaceDir, "kit.yaml");
  if (!existsSync(file)) return [];
  try {
    const parsed = YAML.parse(readFileSync(file, "utf8")) as { private_markers?: unknown } | null;
    if (!Array.isArray(parsed?.private_markers)) return [];
    return parsed.private_markers.filter(
      (marker): marker is string => typeof marker === "string" && marker.trim().length > 0,
    );
  } catch {
    return [];
  }
}

function frontmatter(text: string): unknown {
  const start = /^---\r?\n/.exec(text);
  if (!start) return undefined;
  const rest = text.slice(start[0].length);
  const end = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!end) return undefined;
  return YAML.parse(rest.slice(0, end.index)) ?? {};
}

function machineFileParts(workspaceDir: string): { ids: Set<string>; hosts: Set<string> } {
  const ids = new Set<string>();
  const hosts = new Set<string>();
  const dir = join(workspaceDir, "machines");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { ids, hosts };
  const names = readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const isDocument = name.endsWith(".machine.md");
    const isLocal = name.endsWith(".machine.local");
    if (!isDocument && !isLocal) continue;
    const fileId = name.slice(0, -(isDocument ? ".machine.md" : ".machine.local").length);
    if (fileId) ids.add(fileId);
    try {
      const text = readFileSync(join(dir, name), "utf8");
      const meta = (isLocal ? YAML.parse(text) : frontmatter(text)) as
        { id?: unknown; host?: unknown; hostnames?: unknown } | null | undefined;
      if (typeof meta?.id === "string" && meta.id.trim()) ids.add(meta.id.trim());
      if (typeof meta?.host === "string" && meta.host.trim()) hosts.add(meta.host.trim());
      if (Array.isArray(meta?.hostnames)) {
        for (const host of meta.hostnames) {
          if (typeof host === "string" && host.trim()) hosts.add(host.trim());
        }
      }
    } catch {
      // the file name still contributes the machine id when the yaml cannot parse
    }
  }
  return { ids, hosts };
}

function referenceData(workspaceDir: string): ReferenceData {
  const machines = machineFileParts(workspaceDir);
  return {
    privateMarkers: readKitPrivateMarkers(workspaceDir),
    machineIds: [...machines.ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    machineHosts: [...machines.hosts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name === ".git" && entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  walk(root);
  return out;
}

function readTextFile(file: string): string | undefined {
  const bytes = readFileSync(file);
  const head = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (head.includes(0)) return undefined;
  return bytes.toString("utf8");
}

function isReferenceInput(relativeFile: string): boolean {
  return relativeFile === "kit.yaml" || relativeFile.startsWith("machines/");
}

function addHit(hits: LeakHit[], seen: Set<string>, hit: LeakHit): void {
  const key = `${hit.file}\0${hit.line}\0${hit.rule}`;
  if (seen.has(key)) return;
  seen.add(key);
  hits.push(hit);
}

function addRegexHits(
  hits: LeakHit[],
  seen: Set<string>,
  file: string,
  lineNumber: number,
  line: string,
  regex: RegExp,
  rule: string,
  accept: (match: string) => boolean = () => true,
): void {
  regex.lastIndex = 0;
  for (const match of line.matchAll(regex)) {
    if (!accept(match[0])) continue;
    addHit(hits, seen, { file, line: lineNumber, rule });
    return;
  }
}

function scanLine(
  hits: LeakHit[],
  seen: Set<string>,
  file: string,
  lineNumber: number,
  line: string,
  reference: ReferenceData,
  machineIdRegexes: RegExp[],
  machineHostRegexes: RegExp[],
): void {
  addRegexHits(hits, seen, file, lineNumber, line, IPV4, "ipv4", (ip) => {
    if (!validIpv4(ip)) return false;
    return ip !== "127.0.0.1" && !documentationIpv4(ip);
  });
  addRegexHits(hits, seen, file, lineNumber, line, LOCAL_HOST, "local_host");
  addRegexHits(hits, seen, file, lineNumber, line, HOME_PATH, "home_path");
  addRegexHits(hits, seen, file, lineNumber, line, EMAIL, "email");

  for (const secret of scanSecrets(line)) {
    addHit(hits, seen, { file, line: lineNumber, rule: secret.kind });
  }

  const lower = line.toLowerCase();
  for (const marker of reference.privateMarkers) {
    if (lower.includes(marker.toLowerCase())) {
      addHit(hits, seen, { file, line: lineNumber, rule: "private_marker" });
      break;
    }
  }
  for (const regex of machineIdRegexes) {
    regex.lastIndex = 0;
    if (regex.test(line)) {
      addHit(hits, seen, { file, line: lineNumber, rule: "machine_id" });
      break;
    }
  }
  for (const regex of machineHostRegexes) {
    regex.lastIndex = 0;
    if (regex.test(line)) {
      addHit(hits, seen, { file, line: lineNumber, rule: "machine_host" });
      break;
    }
  }
}

/** Scan a folder for private strings. The result is sorted and duplicate file:line:rule hits are removed. */
export function scanLeakGate(folder: string, options: LeakGateOptions = {}): LeakHit[] {
  const root = resolve(folder);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`not a folder: ${folder}`);
  }
  const workspaceDir = resolve(options.workspaceDir ?? root);
  const reference = referenceData(workspaceDir);
  const machineIdRegexes = reference.machineIds.map(tokenRegex);
  const machineHostRegexes = reference.machineHosts.map(tokenRegex);
  const referenceIsScanRoot = workspaceDir === root;
  const hits: LeakHit[] = [];
  const seen = new Set<string>();

  for (const path of listFiles(root)) {
    const file = relative(root, path).split(sep).join("/");
    if (referenceIsScanRoot && isReferenceInput(file)) continue;
    const text = readTextFile(path);
    if (text === undefined) continue;
    const lines = text.split(LINE_SPLIT);
    for (const [index, line] of lines.entries()) {
      scanLine(hits, seen, file, index + 1, line, reference, machineIdRegexes, machineHostRegexes);
    }
  }

  return hits.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    return 0;
  });
}
