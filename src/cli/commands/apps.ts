import { daemonApi, type ApiError } from "../client.js";
import { printUsage } from "../usage.js";
import type { AppDiff, AppMatrix, AppMatrixMachine } from "../../daemon/api/opsapi.js";
import type { AppLinkWriteResult } from "../../daemon/links/app-link-write.js";

/**
 * `te apps` — read the stored install facts of one App. The daemon joins
 * machine records, observed sightings and the App build/result streams;
 * this command only formats the answer. No probe runs here.
 */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const eq = args.find((a) => a.startsWith(`${n}=`));
  if (eq !== undefined) return eq.slice(n.length + 1);
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const optPresent = (args: string[], n: string) =>
  args.includes(n) || args.some((a) => a.startsWith(`${n}=`));
const jsonFlag = (args: string[]) => flag(args, "--json") || flag(args, "-json");

const VALUE_OPTIONS = new Set(["--ws", "--name", "--purpose", "--publish", "--publish-fields"]);

const positional = (args: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_OPTIONS.has(args[i])) i++;
    else if (!args[i].startsWith("-")) out.push(args[i]);
  }
  return out;
};

const USAGE = `usage: te apps <cmd>
  matrix <app> [--ws w] [--json]              every machine that installs the app
  diff <app> <machine-a> <machine-b> [--ws w] [--json]
                                             only the facts that differ
  link <app> <workspace:app> [--name n] [--purpose text]
      [--publish <section,...>] [--publish-fields <field,...>] [--dry-run] [--ws w] [--json]
                                             link an App to an App in another workspace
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

function listOption(args: string[], name: string): string[] | undefined {
  const raw = opt(args, name);
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Format the human text of one App-link write or dry run. */
export function formatAppLinkResult(result: AppLinkWriteResult): string {
  const lines = [
    `${result.dry_run ? "dry run: " : ""}link ${result.consumer.workspace}:${result.consumer.app_id} -> ${result.target} as ${result.name}`,
  ];
  const sideLine = (label: string, side: AppLinkWriteResult["consumer"]) => {
    const state = side.changed ? (result.dry_run ? "would write" : "written") : "unchanged";
    lines.push(`${label} ${side.file}: ${state}`);
    if (side.diff) lines.push(side.diff);
  };
  sideLine("consumer", result.consumer);
  sideLine("producer", result.producer);
  if (!result.consumer.changed && !result.producer.changed) lines.push("no file changed");
  if (!result.producer.published) {
    lines.push(`content is not published to workspace '${result.consumer.workspace}'`);
    if (result.publish_command) lines.push(`publish it with: ${result.publish_command}`);
  }
  return lines.join("\n");
}

type AppsApi = (method: string, path: string, body?: unknown) => Promise<unknown>;

/**
 * The `te apps link` command body, separated for its unit test. It returns
 * the exit code and the complete output text instead of printing directly.
 */
export async function runAppsLink(args: string[], api: AppsApi): Promise<[number, string]> {
  const json = jsonFlag(args);
  const errorText = (e: unknown): string => {
    const err = e as ApiError & { code?: string };
    return json
      ? JSON.stringify({ error: err.code ?? "ERROR", message: err.message }, null, 2)
      : `ERROR ${err.code ?? "ERROR"}: ${err.message}`;
  };
  const [consumerApp, target] = positional(args);
  if (!consumerApp || !target) return [4, USAGE];
  for (const name of ["--name", "--purpose", "--publish", "--publish-fields"]) {
    if (optPresent(args, name) && opt(args, name) === undefined) return [4, USAGE];
  }
  const publish = listOption(args, "--publish");
  const publishFields = listOption(args, "--publish-fields");
  if (optPresent(args, "--publish") && !publish?.length) return [4, USAGE];
  if (optPresent(args, "--publish-fields") && !publishFields?.length) return [4, USAGE];

  const q = new URLSearchParams();
  const ws = opt(args, "--ws");
  if (ws) q.set("ws", ws);
  const body = {
    consumer_app: consumerApp,
    target,
    ...(opt(args, "--name") !== undefined ? { name: opt(args, "--name") } : {}),
    ...(opt(args, "--purpose") !== undefined ? { purpose: opt(args, "--purpose") } : {}),
    ...(publish?.length ? { publish } : {}),
    ...(publishFields?.length ? { publish_fields: publishFields } : {}),
    ...(flag(args, "--dry-run") || flag(args, "-dry-run") ? { dry_run: true } : {}),
  };
  try {
    const data = (await api(
      "POST",
      `/api/apps/link${q.size ? `?${q}` : ""}`,
      body,
    )) as AppLinkWriteResult;
    return [0, json ? JSON.stringify(data, null, 2) : formatAppLinkResult(data)];
  } catch (e) {
    return [3, errorText(e)];
  }
}

export async function appsCmd(args: string[], home?: string): Promise<number> {
  const sub = args[0];
  const pos = positional(args.slice(1));
  const json = jsonFlag(args);
  try {
    if (sub === "link") {
      const [code, text] = await runAppsLink(args.slice(1), (method, path, body) =>
        daemonApi(method, path, body, home),
      );
      if (text) console.log(text);
      return code;
    }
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
