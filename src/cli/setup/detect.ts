/**
 * src/cli/setup/detect.ts — read-only client detection for `te setup` (TE-0735).
 *
 * Probes a SetupEnv for the markers declared in registry.ts: commands on
 * PATH, documented config locations under the home dir, exact workspace
 * filenames, and extension dirs. It writes nothing and reads no file
 * contents — a marker's presence (and staleness: empty file, empty dir,
 * dangling link) is all it reports, so no private project contents or
 * secrets are scanned. Tests pass their own `pathDirs` so a temp home
 * fully controls what "on PATH" means.
 *
 * Three things stay separate, per the task summary:
 *   - the host editor install  (role "host" markers — VS Code for
 *     extension clients)
 *   - the agent client itself  (role "client" markers — extension dir,
 *     own command, own config)
 *   - a working MCP connection — presence of the config file is reported
 *     as a marker only; nothing here claims a live connection (that is
 *     the adapter's verify() and the TE-0743 run)
 */

import { accessSync, constants, lstatSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  CLIENT_REGISTRY,
  type ClientRegistryEntry,
  type ExtensionProbe,
  type MarkerRole,
  type PathProbe,
} from "./registry.js";
import {
  stdioServerSpec,
  type ClientDetection,
  type ClientScope,
  type HostInstall,
  type ProbeHit,
  type SetupEnv,
} from "./types.js";

export interface DetectOptions {
  /** dirs searched for client commands — defaults to the process PATH */
  pathDirs?: string[];
}

/** one probe result with the registry fields the hit type drops */
interface RawHit {
  hit: ProbeHit;
  role: MarkerRole;
  install?: string;
  shared?: string;
  /** why the marker does not count — "empty file" | "empty dir" | "dangling link" */
  stale?: string;
}

function defaultPathDirs(): string[] {
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean);
}

/** first executable `name` under the path dirs — never runs it */
function findCommand(name: string, pathDirs: string[]): string | undefined {
  const seen = new Set<string>();
  for (const dir of pathDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not there or not executable */
    }
  }
  return undefined;
}

function detail(label: string, stale: string | undefined, shared: string | undefined): string {
  let out = label;
  if (stale !== undefined) out += ` — stale: ${stale}`;
  if (shared !== undefined) out += ` (shared with ${shared})`;
  return out;
}

/** stat a documented path — existence and emptiness only, contents are never read */
function probePath(abs: string, spec: PathProbe): RawHit | undefined {
  const lst = lstatSync(abs, { throwIfNoEntry: false });
  if (lst === undefined) return undefined;
  let st = lst;
  let stale: string | undefined;
  if (lst.isSymbolicLink()) {
    const real = statSync(abs, { throwIfNoEntry: false });
    if (real === undefined) {
      stale = "dangling link";
    } else {
      st = real;
    }
  }
  if (stale === undefined) {
    if (st.isFile() && st.size === 0) {
      stale = "empty file";
    } else if (st.isDirectory()) {
      try {
        if (readdirSync(abs).length === 0) stale = "empty dir";
      } catch {
        /* unreadable — still a marker */
      }
    }
  }
  return {
    hit: { kind: spec.kind, where: abs, detail: detail(spec.label, stale, spec.sharedWith) },
    role: spec.role,
    install: spec.install,
    shared: spec.sharedWith,
    stale,
  };
}

/**
 * List one extension dir for the client's published ids
 * ("github.copilot-1.2.3" matches prefix "github.copilot"). The extensions
 * root is the client's own dir — the only place a listing is taken.
 */
function probeExtensions(home: string, spec: ExtensionProbe): RawHit[] {
  const root = join(home, spec.root);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: RawHit[] = [];
  for (const name of names.sort()) {
    if (
      !spec.prefixes.some((p) => name === p || name.startsWith(`${p}-`) || name.startsWith(`${p}_`))
    ) {
      continue;
    }
    const abs = join(root, name);
    let stale: string | undefined;
    try {
      if (readdirSync(abs).length === 0) stale = "empty dir";
    } catch {
      /* not a dir or unreadable — still a marker */
    }
    out.push({
      hit: {
        kind: "extension",
        where: abs,
        detail: detail(`${spec.label} (${name})`, stale, spec.sharedWith),
      },
      role: spec.role,
      install: spec.install,
      shared: spec.sharedWith,
      stale,
    });
  }
  return out;
}

/**
 * Probe the env for one client. Pure: writes nothing, reads no marker
 * contents. Host state derives from fresh (non-stale) markers:
 *   installed — a non-shared client marker found
 *   partial   — markers exist, but every client marker is stale, shared
 *               with another product, or (for extensions) only the host
 *               editor was found
 *   absent    — no markers at all
 * `ambiguous` names markers that could be more than one install (two
 * install-root groups) or that prove a different product.
 */
export function detectClient(
  env: SetupEnv,
  entry: ClientRegistryEntry,
  opts?: DetectOptions,
): ClientDetection {
  const pathDirs = opts?.pathDirs ?? defaultPathDirs();
  const raws: RawHit[] = [];

  for (const cmd of entry.probes.commands) {
    const where = findCommand(cmd.name, pathDirs);
    if (where !== undefined) {
      raws.push({
        hit: { kind: "command", where, detail: detail(cmd.label, undefined, cmd.sharedWith) },
        role: cmd.role,
        install: cmd.install,
        shared: cmd.sharedWith,
      });
    }
  }
  for (const spec of entry.probes.homePaths) {
    const hit = probePath(join(env.home, spec.path), spec);
    if (hit !== undefined) raws.push(hit);
  }
  if (env.workspaceRoot !== undefined) {
    for (const spec of entry.probes.workspacePaths) {
      const hit = probePath(join(env.workspaceRoot, spec.path), spec);
      if (hit !== undefined) raws.push(hit);
    }
  }
  for (const spec of entry.probes.extensions) {
    raws.push(...probeExtensions(env.home, spec));
  }

  const fresh = raws.filter((h) => h.stale === undefined);
  const freshClient = fresh.filter((h) => h.role === "client");
  const host: HostInstall = freshClient.some((h) => h.shared === undefined)
    ? "installed"
    : raws.length > 0
      ? "partial"
      : "absent";

  let ambiguous: string | undefined;
  const groups = [
    ...new Set(raws.map((h) => h.install).filter((g): g is string => g !== undefined)),
  ];
  if (groups.length > 1) {
    ambiguous =
      entry.probes.ambiguityNote ??
      `markers under ${groups.join(" and ")} — could be more than one install`;
  } else if (
    freshClient.length > 0 &&
    freshClient.every((h) => h.shared !== undefined) &&
    entry.probes.sharedNote !== undefined
  ) {
    ambiguous = entry.probes.sharedNote;
  }

  return { client: entry.record.id, host, hits: raws.map((h) => h.hit), ambiguous };
}

/** every registered client — present and absent alike */
export function detectClients(env: SetupEnv, opts?: DetectOptions): ClientDetection[] {
  return CLIENT_REGISTRY.map((entry) => detectClient(env, entry, opts));
}

/** the clients detection found something for — installed or partial */
export function foundClients(detections: ClientDetection[]): ClientDetection[] {
  return detections.filter((d) => d.host !== "absent");
}

/** one report line per client — the `te setup --detect` shape */
export function formatDetectionReport(env: SetupEnv, detections: ClientDetection[]): string[] {
  const lines = [
    `home: ${env.home}${env.workspaceRoot !== undefined ? `  workspace: ${env.workspaceRoot}` : ""}`,
  ];
  for (const d of detections) {
    if (d.host === "absent") continue;
    const what = d.hits.map((h) => `${h.kind} ${h.detail ?? h.where}`).join("; ");
    lines.push(`${d.client}  ${d.host} — ${what}`);
    if (d.ambiguous !== undefined) lines.push(`  ambiguous: ${d.ambiguous}`);
  }
  const absent = detections.filter((d) => d.host === "absent").map((d) => d.client);
  lines.push(absent.length ? `absent: ${absent.join(", ")}` : "absent: none");
  return lines;
}

/** the read-only preview — host state, selected scope, intended paths; no settings or secrets */
export interface SetupPreview {
  client: ClientDetection["client"];
  scope: ClientScope;
  host: HostInstall;
  /** the intended target paths for the scope, resolved */
  paths: string[];
  lines: string[];
}

/**
 * What `te setup` would do for one client and scope — the detection
 * summary plus the resolved target paths and the client's reload step.
 * Marker contents are never read, so nothing private (other servers,
 * tokens) can appear in the output.
 */
export function setupPreview(
  env: SetupEnv,
  entry: ClientRegistryEntry,
  scope: ClientScope,
  opts?: DetectOptions,
): SetupPreview {
  const detection = detectClient(env, entry, opts);
  const rec = entry.record;

  const scopeBase = scope === "workspace" ? env.workspaceRoot : env.home;
  const paths = entry.probes.targets[scope].map((t) =>
    scopeBase !== undefined ? join(scopeBase, t) : t,
  );

  const lines: string[] = [
    `client: ${rec.display} (${rec.id}) — ${rec.kind === "extension" ? `extension in ${rec.host}` : rec.kind}`,
    `host: ${detection.host}${detection.hits.length ? ` — ${detection.hits.map((h) => h.detail ?? h.where).join("; ")}` : ""}`,
  ];
  if (detection.ambiguous !== undefined) lines.push(`ambiguous: ${detection.ambiguous}`);
  if (!rec.scopes.includes(scope)) {
    lines.push(`scope: ${scope} — not supported; this client takes ${rec.scopes.join(" or ")}`);
  } else {
    lines.push(`scope: ${scope}`);
    if (scope === "workspace" && env.workspaceRoot === undefined)
      lines.push("workspace root: not set");
  }
  const spec = stdioServerSpec(env.teCommand);
  lines.push(
    spec.transport === "stdio"
      ? `server: stdio "${[spec.command, ...(spec.args ?? [])].join(" ")}"`
      : `server: ${spec.transport} ${spec.url}`,
  );
  if (paths.length === 0) {
    lines.push(
      `path: none on disk — the client owns this scope's registration${rec.configCommand !== undefined ? ` (${rec.configCommand})` : ""}`,
    );
  } else {
    for (const p of paths) lines.push(`path: ${p}`);
  }
  if (rec.configCommand !== undefined)
    lines.push(`method: prefer the client's own "${rec.configCommand}" over editing the file`);
  lines.push(`step: ${rec.reload}`);

  return { client: rec.id, scope, host: detection.host, paths, lines };
}
