import { daemonApi, type ApiError } from "../client.js";
import { printUsage } from "../usage.js";
import type { AppDiff, AppMatrix, AppMatrixMachine } from "../../daemon/api/opsapi.js";

/**
 * `te apps` — read the stored install facts of one App. The daemon joins
 * machine records, observed sightings and the App build/result streams;
 * this command only formats the answer. No probe runs here.
 */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const jsonFlag = (args: string[]) => flag(args, "--json") || flag(args, "-json");

const positional = (args: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ws") i++;
    else if (!args[i].startsWith("-")) out.push(args[i]);
  }
  return out;
};

const USAGE = `usage: te apps <cmd>
  matrix <app> [--ws w] [--json]              every machine that installs the app
  diff <app> <machine-a> <machine-b> [--ws w] [--json]
                                             only the facts that differ
`;

function ageText(ms: number | undefined): string {
  if (ms === undefined) return "-";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

const shortHash = (v: string | undefined): string => (v ? v.slice(0, 12) : "-");

function buildText(row: AppMatrixMachine): string {
  if (!row.build) return "-";
  const commit = row.build.commit ? row.build.commit.slice(0, 7) : "build";
  return `${commit}${row.build.machine ? `@${row.build.machine}` : ""}`;
}

function resultText(row: AppMatrixMachine): string {
  if (!row.result) return "-";
  const installed =
    typeof row.artifact_hash.value === "string" ? row.artifact_hash.value : undefined;
  const other = installed && row.result.artifact_hash !== installed;
  return `${row.result.verdict}${other || !installed ? `@${shortHash(row.result.artifact_hash)}` : ""}`;
}

function printTable(head: string[], rows: string[][]): void {
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const line = (r: string[]) =>
    r
      .map((v, c) => v.padEnd(widths[c]))
      .join("  ")
      .trimEnd();
  console.log(line(head));
  for (const r of rows) console.log(line(r));
}

function printMatrix(m: AppMatrix): void {
  if (!m.machines.length) {
    console.log(`no machine installs ${m.app}`);
    return;
  }
  printTable(
    [`machine`, `role`, `build`, `version`, `artifact`, `result`, `last good`, `facts`, `stale`],
    m.machines.map((r) => [
      r.machine,
      r.role ?? "-",
      buildText(r),
      typeof r.version.value === "string" ? r.version.value : "-",
      shortHash(typeof r.artifact_hash.value === "string" ? r.artifact_hash.value : undefined),
      resultText(r),
      shortHash(r.last_good_build),
      ageText(r.facts_age_ms),
      r.stale_facts.length ? r.stale_facts.join(",") : "-",
    ]),
  );
}

const valueText = (v: unknown): string => {
  if (v === undefined) return "-";
  if (typeof v === "object" && v !== null) return JSON.stringify(v);
  return String(v);
};

function printDiff(d: AppDiff): void {
  if (d.equal) {
    console.log("no difference");
    return;
  }
  console.log(`${d.app}: ${d.a} vs ${d.b}`);
  for (const group of ["system", "libs", "config", "binary", "result"] as const) {
    const rows = Object.entries(d.groups[group]);
    if (!rows.length) continue;
    console.log(`${group}:`);
    for (const [key, v] of rows) {
      const stale = `${v.a_stale ? ` (${d.a} stale)` : ""}${v.b_stale ? ` (${d.b} stale)` : ""}`;
      console.log(`  ${key}: ${valueText(v.a)} != ${valueText(v.b)}${stale}`);
    }
  }
}

export async function appsCmd(args: string[], home?: string): Promise<number> {
  const sub = args[0];
  const pos = positional(args.slice(1));
  const json = jsonFlag(args);
  try {
    if (sub === "matrix") {
      const app = pos[0];
      if (!app) {
        printUsage(USAGE);
        return 4;
      }
      const q = new URLSearchParams();
      const ws = opt(args, "--ws");
      if (ws) q.set("ws", ws);
      const data = (await daemonApi(
        "GET",
        `/api/ops/apps/${encodeURIComponent(app)}/matrix${q.size ? `?${q}` : ""}`,
        undefined,
        home,
      )) as AppMatrix;
      if (json) console.log(JSON.stringify(data, null, 2));
      else printMatrix(data);
      return 0;
    }
    if (sub === "diff") {
      const [app, a, b] = pos;
      if (!app || !a || !b) {
        printUsage(USAGE);
        return 4;
      }
      const q = new URLSearchParams({ a, b });
      const ws = opt(args, "--ws");
      if (ws) q.set("ws", ws);
      const data = (await daemonApi(
        "GET",
        `/api/ops/apps/${encodeURIComponent(app)}/diff?${q}`,
        undefined,
        home,
      )) as AppDiff;
      if (json) console.log(JSON.stringify(data, null, 2));
      else printDiff(data);
      return 0;
    }
    printUsage(USAGE);
    return sub ? 4 : 0;
  } catch (e) {
    const err = e as ApiError & { code?: string };
    if (json)
      console.log(JSON.stringify({ error: err.code ?? "ERROR", message: err.message }, null, 2));
    else console.log(`ERROR ${err.code ?? "ERROR"}: ${err.message}`);
    return 3;
  }
}
