/**
 * test/e2e/harness.ts — the A4 end-to-end harness (TE-0264).
 *
 * Starts the built daemon (dist/daemon/main.js) on a fake workspace from
 * scripts/fake-workspace.ts, under a scratch TEAMENGAGE_HOME and a free
 * TE_PORT, then drives the work loop over the agent HTTP API and the te
 * CLI. Runs under `node --experimental-strip-types` — self-contained like
 * scripts/fake-workspace.ts (src/*.ts .js-specifier imports do not resolve
 * there). run.ts drives the daemon; harness.test.ts unit-tests the pure
 * helpers (isVolatileTePath and friends) — importing the module is safe,
 * nothing spawns until a function is called.
 *
 * SAFETY: the harness refuses to start when TEAMENGAGE_HOME is unset or
 * resolves into the default ~/.teamengage — a run there would mutate the
 * real install.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)); // test/e2e
export const REPO_ROOT = resolve(HERE, "..", "..");
export const SNAPSHOT_DIR = join(HERE, "snapshots");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Hard stop: message on stderr, exit 1. Used for the safety guard and setup failures. */
export function fail(why: string): never {
  process.stderr.write(`e2e harness: ${why}\n`);
  process.exit(1);
}

/**
 * The one guard that must run before anything else: TEAMENGAGE_HOME must
 * point at a scratch dir. Unset, the real home, or anything inside the real
 * ~/.teamengage is refused — the spawned daemon would write daemon.json,
 * token and daemon.lock there.
 */
export function guardHome(): string {
  const raw = process.env.TEAMENGAGE_HOME;
  if (!raw || !raw.trim()) {
    fail(
      "refused to start: TEAMENGAGE_HOME is unset — point it at a scratch dir " +
        "(npm run test:e2e does this for you); the real ~/.teamengage is never a valid target",
    );
  }
  const expanded =
    raw!.trim() === "~" || raw!.trim().startsWith("~/")
      ? join(homedir(), raw!.trim().slice(1))
      : raw!.trim();
  const home = resolve(expanded);
  const realTeDir = join(homedir(), ".teamengage");
  if (
    home === homedir() ||
    home === realTeDir ||
    home.startsWith(realTeDir + sep) ||
    join(home, ".teamengage") === realTeDir
  ) {
    fail(
      `refused to start: TEAMENGAGE_HOME '${raw}' resolves into the real ${realTeDir} — ` +
        "a daemon there would overwrite the live install",
    );
  }
  return home;
}

/** A free loopback port — bound, read, released. */
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => (port ? res(port) : rej(new Error("no port"))));
    });
  });
}

/**
 * Put the constant fixed-steward bootstrap behind the scenario. The e2e
 * exercises the work loop, not the one-time upgrade sync warning; the
 * creation path itself has its own integration test. Existing records win,
 * so a daemon restart never overwrites an amend.
 */
function preseedFixedStewards(home: string): void {
  const ws = join(home, "ws");
  if (!existsSync(join(ws, ".teamengage", "workspace.yaml"))) return;
  const machineText = existsSync(join(home, ".teamengage", "machine.yaml"))
    ? readFileSync(join(home, ".teamengage", "machine.yaml"), "utf8")
    : "";
  const machine = /^name:\s*(.+)$/m.exec(machineText)?.[1]?.trim() || "e2e";
  const mandatesDir = join(ws, ".teamengage", "mandates");
  mkdirSync(mandatesDir, { recursive: true });
  const slotsPresent = new Set<string>();
  let highest = 0;
  for (const name of readdirSync(mandatesDir)) {
    const match = /^M-(\d+)\.json$/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
    try {
      const m = JSON.parse(readFileSync(join(mandatesDir, name), "utf8")) as { fixed?: unknown };
      if (typeof m.fixed === "string") slotsPresent.add(m.fixed);
    } catch {
      // a non-mandate file in the directory is not this fixture's concern
    }
  }
  const slots: Array<[string, string[]]> = [
    ["light", ["answer", "approve"]],
    ["full", ["answer", "approve", "accept"]],
    ["custom", ["answer"]],
  ];
  const written: string[] = [];
  for (const [slot, powers] of slots) {
    if (slotsPresent.has(slot)) continue;
    highest += 1;
    const id = `M-${String(highest).padStart(4, "0")}`;
    const at = "2026-01-01T00:00:00.000Z";
    writeFileSync(
      join(mandatesDir, `${id}.json`),
      `${JSON.stringify(
        {
          id,
          request: `fixed ${slot} steward`,
          scope: "",
          powers,
          fixed: slot,
          budget: {},
          stop: {},
          escalate: [],
          history: [],
          state: "active",
          runs: 0,
          cost: 0,
          created_by: { session: "daemon", machine },
          created_at: at,
          confirmed_at: at,
        },
        null,
        2,
      )}\n`,
    );
    written.push(`.teamengage/mandates/${id}.json`);
  }
  if (!written.length || !existsSync(join(ws, ".git"))) return;
  const git = (args: string[]): string => {
    const r = spawnSync("git", ["-C", ws, ...args], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`fixed-steward fixture git ${args.join(" ")}: ${r.stderr}`);
    return `${r.stdout}`;
  };
  git(["add", "--", ...written]);
  git(["commit", "-m", "te: fixed steward fixture", "--", ...written]);
  if (git(["remote"]).split(/\s+/).includes("origin")) {
    const branch = git(["branch", "--show-current"]).trim() || "main";
    git(["push", "origin", `HEAD:${branch}`]);
  }
}

export interface DaemonProc {
  url: string;
  port: number;
  token: string;
  pid: number;
  output: () => string;
  stop: () => Promise<void>;
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const deadline = Date.now() + 15_000;
  while (child.exitCode === null && Date.now() < deadline) await sleep(100);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await sleep(200);
  }
}

/**
 * Spawn `node dist/daemon/main.js` with the scratch TEAMENGAGE_HOME and a
 * free TE_PORT. The real bound port comes back from daemon.json — the
 * daemon falls back to a random port when the preferred one is taken, so
 * the env value alone is not authoritative.
 */
export async function startDaemon(home: string): Promise<DaemonProc> {
  const entry = join(REPO_ROOT, "dist", "daemon", "main.js");
  if (!existsSync(entry)) fail(`built daemon missing at ${entry} — run 'npm run build' first`);
  preseedFixedStewards(home);
  const wantPort = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, TEAMENGAGE_HOME: home, TE_PORT: String(wantPort) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  child.stdout?.on("data", (d) => (out += String(d)));
  child.stderr?.on("data", (d) => (out += String(d)));

  const infoPath = join(home, ".teamengage", "daemon.json");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    if (existsSync(infoPath)) {
      let info: { pid: number; port: number; token: string } | null = null;
      try {
        info = JSON.parse(readFileSync(infoPath, "utf8"));
      } catch {
        info = null;
      }
      if (info) {
        try {
          const r = await fetch(`http://127.0.0.1:${info.port}/health`, {
            signal: AbortSignal.timeout(1_000),
          });
          if (r.ok) {
            return {
              url: `http://127.0.0.1:${info.port}`,
              port: info.port,
              token: info.token,
              pid: info.pid,
              output: () => out,
              stop: () => stopDaemon(child),
            };
          }
        } catch {
          /* not answering yet */
        }
      }
    }
    await sleep(150);
  }
  child.kill("SIGKILL");
  fail(`daemon did not come up within 30s:\n${out}`);
}

/** One agent session on the plain-HTTP agent API. */
export class Agent {
  private base: string;
  readonly token: string;
  private constructor(base: string, token: string) {
    this.base = base;
    this.token = token;
  }

  /** POST /agent/hello → { agent, text } — token comes from the first line. */
  static async hello(
    base: string,
    args: Record<string, unknown>,
  ): Promise<{ agent: Agent; text: string }> {
    const r = await fetch(`${base}/agent/hello`, {
      method: "POST",
      body: JSON.stringify(args),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`hello failed (HTTP ${r.status}): ${text.trim()}`);
    const token = /^token (\S+)/m.exec(text)?.[1];
    if (!token) throw new Error(`hello returned no token: ${text.trim()}`);
    return { agent: new Agent(base, token), text };
  }

  /** POST /agent/<tool>[/<id>] with the session token. */
  async call(
    tool: string,
    id?: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; text: string }> {
    const url = id ? `${this.base}/agent/${tool}/${id}` : `${this.base}/agent/${tool}`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "x-te-session": this.token },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, text: await r.text() };
  }
}

/** One `te` CLI call against the scratch home; never throws — the exit code is the result. */
export function te(home: string, args: string[]): { code: number; out: string } {
  const cli = join(REPO_ROOT, "dist", "cli", "main.js");
  const r = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, TEAMENGAGE_HOME: home },
    encoding: "utf8",
    windowsHide: true,
  });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/**
 * Mask every value that changes between runs: timestamps, session id
 * suffixes (`agent@machine#xxxx`), long hex strings (tokens, commit shas),
 * ports and absolute scratch/repo paths. What is left must be identical
 * from run to run.
 *
 * `version:` is masked too: the daemon's plans watcher can, on a rare
 * duplicate fs event, mistake its own write for a human edit and bump
 * version/updated with no other change — a known race outside the
 * scenario's control. Content, status and History stay asserted.
 */
export function normalize(text: string, scratch: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TS>")
    .replace(/\d{4}-\d{2}-\d{2}/g, "<DATE>")
    .replace(/#[0-9a-f]{4}\b/g, "#xxxx")
    .replace(/\btoken \S+/g, "token <TOK>")
    .replace(/\bpid \d+\b/g, "pid <PID>")
    .replace(/\b[0-9a-f]{20,}\b/g, "<HEX>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
    .replace(/^version: \d+$/gm, "version: <V>")
    .split(scratch)
    .join("<SCRATCH>")
    .split(REPO_ROOT)
    .join("<REPO>");
}

function walk(dir: string, rel: string, out: string[], skip: (rel: string) => boolean): void {
  for (const name of readdirSync(dir)) {
    const r = rel ? `${rel}/${name}` : name;
    if (skip(r)) continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) walk(abs, r, out, skip);
    else out.push(r);
  }
}

/**
 * An untouched fixed-steward bootstrap record is constant noise in every
 * step snapshot. Once it changes — paused, amended, used — it is state and
 * the snapshot keeps it.
 */
function untouchedFixedSteward(root: string, rel: string): boolean {
  if (!/^\.teamengage\/mandates\/M-\d+\.json$/.test(rel)) return false;
  try {
    const m = JSON.parse(readFileSync(join(root, rel), "utf8")) as {
      fixed?: unknown;
      state?: unknown;
      scope?: unknown;
      history?: unknown;
    };
    return (
      typeof m.fixed === "string" &&
      ["light", "full", "custom"].includes(m.fixed) &&
      m.state === "active" &&
      m.scope === "" &&
      Array.isArray(m.history) &&
      m.history.length === 0
    );
  } catch {
    return false;
  }
}

/**
 * The comparable state of the fake workspace: every file under the root
 * (except .git internals and the event log, which gets its own track), the
 * event log lines, and the bare remote's refs — all normalized. One big
 * text per step, compared to snapshots/<step>.snap.
 */
export function captureState(root: string, scratch: string): string {
  const parts: string[] = ["## files\n"];
  const files: string[] = [];
  const skip = (r: string) =>
    r === ".git" ||
    r.startsWith(".git/") ||
    r.startsWith(".teamengage/events") ||
    untouchedFixedSteward(root, r);
  walk(root, "", files, skip);
  for (const rel of files.sort()) {
    const text = readFileSync(join(root, rel), "utf8");
    parts.push(`=== ${rel}\n${normalize(text, scratch)}`);
    if (!text.endsWith("\n")) parts.push("\n");
  }
  parts.push("## events\n");
  const evDir = join(root, ".teamengage", "events");
  if (existsSync(evDir)) {
    const evs: string[] = [];
    walk(evDir, "", evs, () => false);
    for (const rel of evs.sort()) {
      for (const line of readFileSync(join(evDir, rel), "utf8").split("\n")) {
        if (line.trim()) parts.push(`${normalize(line, scratch)}\n`);
      }
    }
  }
  parts.push("## remote\n");
  const bare = join(scratch, "remote.git");
  if (existsSync(bare)) {
    const refs =
      spawnSync("git", ["-C", bare, "for-each-ref", "--format=%(refname) %(objectname)"], {
        encoding: "utf8",
        windowsHide: true,
      }).stdout ?? "";
    for (const l of refs.split("\n")) if (l.trim()) parts.push(`${normalize(l, scratch)}\n`);
  }
  return parts.join("");
}

function firstDiff(want: string, got: string): string {
  const a = want.split("\n");
  const b = got.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const at = (lines: string[], n: number) =>
    lines.slice(Math.max(0, n - 3), n + 3).map((l, k) => `${Math.max(0, n - 3) + k + 1}: ${l}`);
  return (
    `first difference at line ${i + 1} (${a.length} vs ${b.length} lines)\n` +
    `--- expected\n${at(a, i).join("\n")}\n--- actual\n${at(b, i).join("\n")}`
  );
}

/**
 * Compare the captured state with snapshots/<name>.snap. A missing file is
 * written (first run records); TE_E2E_UPDATE=1 rewrites on demand. A
 * mismatch throws with the first differing lines.
 */
export function snapshot(name: string, actual: string): void {
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const path = join(SNAPSHOT_DIR, `${name}.snap`);
  if (process.env.TE_E2E_UPDATE === "1" || !existsSync(path)) {
    writeFileSync(path, actual);
    process.stdout.write(`    snapshot ${name} — recorded\n`);
    return;
  }
  const want = readFileSync(path, "utf8");
  if (want !== actual)
    throw new Error(`snapshot ${name}.snap differs:\n${firstDiff(want, actual)}`);
}

/**
 * Recursive mtime+size fingerprint of a directory — files and dirs.
 * Used on the real ~/.teamengage: nothing under it may change while the
 * harness runs.
 */
export function fingerprint(root: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(root)) return out;
  const walkFp = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const r = rel ? `${rel}/${name}` : name;
      try {
        const st = statSync(join(dir, name));
        out.set(r, `${st.isDirectory() ? "d" : "f"}:${st.size}:${st.mtimeMs}`);
        if (st.isDirectory()) walkFp(join(dir, name), r);
      } catch {
        /* vanished mid-walk */
      }
    }
  };
  walkFp(root, "");
  return out;
}

export interface FpDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export function diffFingerprints(before: Map<string, string>, after: Map<string, string>): FpDiff {
  const d: FpDiff = { added: [], removed: [], changed: [] };
  for (const [k, v] of after) {
    const b = before.get(k);
    if (b === undefined) d.added.push(k);
    else if (b !== v) d.changed.push(k);
  }
  for (const k of before.keys()) if (!after.has(k)) d.removed.push(k);
  return d;
}

/**
 * Dirs under the real ~/.teamengage that demos or other agents' runs write
 * (demos, verify-logs, ops-logs, …). Their churn is not ours; everything else is.
 */
export const VOLATILE_TE_PATHS = [
  "demos/",
  "demo-homes/",
  "verify-logs/",
  "ops-logs/",
  "ops-probes/",
  "runs/",
  "manual-runs/",
  "transcripts/",
  "skill-backups/",
  "observed/",
];

export function isVolatileTePath(rel: string): boolean {
  return VOLATILE_TE_PATHS.some((v) => rel === v.slice(0, -1) || rel.startsWith(v));
}
