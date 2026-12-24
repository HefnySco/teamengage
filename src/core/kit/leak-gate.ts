import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { scanSecrets } from "../files/secrets.js";
import { loadMachines } from "../ops/machine.js";

/**
 * Contributor Kit leak gate (TEO-0029): a deterministic local scan of a
 * folder before it becomes public. It never calls the network and it never
 * prints the matched value — a hit names only file, line and rule.
 *
 * `kit.yaml` and `machines/` are reference inputs only when the caller
 * explicitly passes the scanned folder as workspaceDir. Otherwise they are
 * scan content too, so an export cannot hide a copied machine file there.
 */

export interface LeakHit {
  /** folder-relative file path, with forward slashes */
  file: string;
  /** 1-based line number; 0 when the path itself matched */
  line: number;
  /** the rule that matched: ipv4, local_host, home_path, email, github_token, … */
  rule: string;
}

export interface LeakGateOptions {
  /** workspace that supplies kit.yaml and machines/ — defaults to the scanned folder */
  workspaceDir?: string;
  /** TeamEngage home for the machine merge — tests pass a fixture home */
  home?: string;
}

interface ReferenceData {
  privateMarkers: string[];
  machineIds: string[];
  machineHosts: string[];
}

interface ScanEntry {
  path: string;
  file: string;
  directory: boolean;
  symlink: boolean;
}

const LINE_SPLIT = /\r\n|\r|\n|\u2028|\u2029/;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g;
const LOCAL_HOST = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local\b(?!\.\w)/gi;
const HOME_PATH = /\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const TOKEN_CHAR = "A-Za-z0-9._-";

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A private machine name is a token; dots, underscores and hyphens continue the token. */
const tokenRegex = (text: string): RegExp =>
  new RegExp(
    `(?<![${TOKEN_CHAR}])${escaped(text)}(?=\\.(?![${TOKEN_CHAR}])|(?![${TOKEN_CHAR}]))`,
    "gi",
  );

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

function errorLine(error: unknown): string {
  return (error as Error).message.split("\n")[0];
}

function readKitPrivateMarkers(workspaceDir: string): string[] {
  const file = join(workspaceDir, "kit.yaml");
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = YAML.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`kit.yaml: invalid YAML: ${errorLine(error)}`);
  }
  if (parsed === null || parsed === undefined) return [];
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("kit.yaml: expected a mapping");
  }
  const markers = (parsed as { private_markers?: unknown }).private_markers;
  if (markers === undefined) return [];
  if (!Array.isArray(markers)) {
    throw new Error("kit.yaml: private_markers must be a list of strings");
  }
  const out: string[] = [];
  for (const marker of markers) {
    if (typeof marker !== "string" || marker.trim().length === 0) {
      throw new Error("kit.yaml: private_markers must be a list of strings");
    }
    out.push(marker.trim());
  }
  return out;
}

function machineFileParts(
  workspaceDir: string,
  home?: string,
): { ids: Set<string>; hosts: Set<string> } {
  let loaded: ReturnType<typeof loadMachines>;
  try {
    loaded = loadMachines(workspaceDir, home === undefined ? {} : { home });
  } catch (error) {
    throw new Error(`machines: ${errorLine(error)}`);
  }
  const errors = loaded.flatMap((entry) => (entry.error ? [`${entry.file}: ${entry.error}`] : []));
  if (errors.length) throw new Error(errors.join("; "));

  const ids = new Set<string>();
  const hosts = new Set<string>();
  for (const entry of loaded) {
    if (!entry.machine) continue;
    ids.add(entry.machine.id);
    if (entry.machine.host?.trim()) hosts.add(entry.machine.host.trim());
    if (entry.machine.ip?.trim()) hosts.add(entry.machine.ip.trim());
    for (const host of entry.machine.hostnames) {
      if (host.trim()) hosts.add(host.trim());
    }
  }
  return { ids, hosts };
}

function referenceData(workspaceDir: string, home?: string): ReferenceData {
  const machines = machineFileParts(workspaceDir, home);
  return {
    privateMarkers: readKitPrivateMarkers(workspaceDir),
    machineIds: [...machines.ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    machineHosts: [...machines.hosts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

function listEntries(root: string): ScanEntry[] {
  const out: ScanEntry[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name === ".git" && entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      const file = relative(root, path).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        out.push({ path, file, directory: false, symlink: true });
      } else if (entry.isDirectory()) {
        out.push({ path, file, directory: true, symlink: false });
        walk(path);
      } else if (entry.isFile()) {
        out.push({ path, file, directory: false, symlink: false });
      }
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
  return (
    relativeFile === "kit.yaml" ||
    relativeFile === "machines" ||
    relativeFile.startsWith("machines/")
  );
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

function addTokenHits(
  hits: LeakHit[],
  seen: Set<string>,
  file: string,
  lineNumber: number,
  text: string,
  reference: ReferenceData,
  machineIdRegexes: RegExp[],
  machineHostRegexes: RegExp[],
): void {
  const lower = text.toLowerCase();
  for (const marker of reference.privateMarkers) {
    if (lower.includes(marker.toLowerCase())) {
      addHit(hits, seen, { file, line: lineNumber, rule: "private_marker" });
      break;
    }
  }
  for (const regex of machineIdRegexes) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      addHit(hits, seen, { file, line: lineNumber, rule: "machine_id" });
      break;
    }
  }
  for (const regex of machineHostRegexes) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      addHit(hits, seen, { file, line: lineNumber, rule: "machine_host" });
      break;
    }
  }
}

function pathTokenMatch(path: string, names: string[]): boolean {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const segment of path.toLowerCase().split("/")) {
    let end = segment.length;
    while (end > 0) {
      if (wanted.has(segment.slice(0, end))) return true;
      const dot = segment.lastIndexOf(".", end - 1);
      if (dot <= 0) break;
      end = dot;
    }
  }
  return false;
}

function addPathTokenHits(
  hits: LeakHit[],
  seen: Set<string>,
  file: string,
  reference: ReferenceData,
): void {
  const lower = file.toLowerCase();
  for (const marker of reference.privateMarkers) {
    if (lower.includes(marker.toLowerCase())) {
      addHit(hits, seen, { file, line: 0, rule: "private_marker" });
      break;
    }
  }
  if (pathTokenMatch(file, reference.machineIds)) {
    addHit(hits, seen, { file, line: 0, rule: "machine_id" });
  }
  if (pathTokenMatch(file, reference.machineHosts)) {
    addHit(hits, seen, { file, line: 0, rule: "machine_host" });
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

  addTokenHits(hits, seen, file, lineNumber, line, reference, machineIdRegexes, machineHostRegexes);
}

/** Scan a folder for private strings. The result is sorted and duplicate file:line:rule hits are removed. */
export function scanLeakGate(folder: string, options: LeakGateOptions = {}): LeakHit[] {
  const root = resolve(folder);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`not a folder: ${folder}`);
  }
  const workspaceDir = resolve(options.workspaceDir ?? root);
  const reference = referenceData(workspaceDir, options.home);
  const machineIdRegexes = reference.machineIds.map(tokenRegex);
  const machineHostRegexes = reference.machineHosts.map(tokenRegex);
  const referenceIsScanRoot = options.workspaceDir !== undefined && workspaceDir === root;
  const hits: LeakHit[] = [];
  const seen = new Set<string>();

  for (const entry of listEntries(root)) {
    if (referenceIsScanRoot && isReferenceInput(entry.file)) continue;
    addPathTokenHits(hits, seen, entry.file, reference);
    if (entry.directory) continue;
    if (entry.symlink) {
      addHit(hits, seen, { file: entry.file, line: 0, rule: "symlink" });
      continue;
    }
    const text = readTextFile(entry.path);
    if (text === undefined) continue;
    const lines = text.split(LINE_SPLIT);
    for (const [index, line] of lines.entries()) {
      scanLine(
        hits,
        seen,
        entry.file,
        index + 1,
        line,
        reference,
        machineIdRegexes,
        machineHostRegexes,
      );
    }
  }

  return hits.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    return 0;
  });
}
