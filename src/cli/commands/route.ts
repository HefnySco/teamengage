import {
  expandTilde,
  loadRegistry,
  projectEntries,
  resolveWorkspace,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import { routeChat, type RouteResult } from "../../core/route/route.js";
import { printUsage } from "../usage.js";

/**
 * `te route [--cwd <path>] [--json] <text…>` — TE-0791: score every
 * registered workspace on the text and the folder and print the route:
 * the workspace, its Apps with the signal that matched, the alternatives
 * and whether the answer is confident. Read-only; computes directly, no
 * daemon needed. The cwd defaults to the directory te runs in.
 */

const USAGE = `usage: te route [--cwd <path>] [--json] <text…>
  route a chat text and/or folder to a workspace and its Apps
  --cwd <path>   the folder to score (default: the current directory)
  --json         print the raw route result
`;

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};

function printRoute(r: RouteResult): void {
  const appsText = (apps: RouteResult["apps"]) =>
    apps.map((a) => `    ${a.id} — ${a.why} (score ${a.score})`).join("\n");
  if (r.workspace === null) {
    if (!r.alternatives.length) {
      console.log("no route — nothing matched");
      return;
    }
    console.log("no confident route — candidates:");
    for (const alt of r.alternatives) {
      console.log(`  ${alt.workspace} (score ${alt.score})`);
      if (alt.apps.length) console.log(appsText(alt.apps));
    }
    return;
  }
  console.log(`workspace ${r.workspace}${r.confident ? "" : " (not confident)"}`);
  if (r.apps.length) {
    console.log("apps:");
    console.log(appsText(r.apps));
  }
  if (r.alternatives.length) {
    console.log("alternatives:");
    for (const alt of r.alternatives) {
      console.log(`  ${alt.workspace} (score ${alt.score})`);
      if (alt.apps.length) console.log(appsText(alt.apps));
    }
  }
}

export async function routeCmd(args: string[], home?: string): Promise<number> {
  if (flag(args, "--help") || flag(args, "-h")) {
    printUsage(USAGE);
    return 0;
  }
  const cwdArg = opt(args, "--cwd");
  const text = args
    .filter((a, i) => !a.startsWith("-") && args[i - 1] !== "--cwd")
    .join(" ")
    .trim();
  const cwd = cwdArg ?? process.cwd();

  const targets: { name: string; ws: LoadedWorkspace }[] = [];
  for (const [name, entry] of projectEntries(loadRegistry(home))) {
    try {
      targets.push({
        name,
        ws: resolveWorkspace(expandTilde(entry.root, home), { home }),
      });
    } catch (e) {
      process.stderr.write(`te route: skipping workspace '${name}': ${(e as Error).message}\n`);
    }
  }
  if (!targets.length) {
    process.stderr.write("te route: no workspace registered on this machine\n");
    return 1;
  }

  const result = routeChat(targets, { text: text || undefined, cwd }, { home });
  if (flag(args, "--json")) console.log(JSON.stringify(result, null, 2));
  else printRoute(result);
  return 0;
}
