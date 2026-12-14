/**
 * src/cli/commands/setup.ts — `te setup` (TE-0737): detect, preview,
 * apply, check and remove one client's TeamEngage connection.
 *
 * The command connects the adapter registry to the CLI:
 *
 *   te setup [--detect]            detection report for every known client
 *   te setup --agent <name>        preview — the detection summary plus the
 *                                  plan lines; writes nothing
 *   te setup --agent <name> --apply       write the plan's changes
 *   te setup --agent <name> --uninstall   undo the plan's changes
 *   te setup --agent <name> --check       what is configured — a runnable
 *                                         server vs proof inside the client
 *
 * Consent is a hard rule: a preview never applies changes, and an apply
 * writes only after a tty 'y' or an explicit --yes — a noninteractive
 * run without --yes is refused and writes nothing. The default profile
 * is `coder`: setup never installs human powers, dispatch levers or
 * model calls — `human` and `full` are refused outright.
 *
 * Clients without an adapter take the generic path (setup/generic.ts):
 * the 'teamengage' stdio entry merged into their documented config file.
 * Unknown clients get the command and arguments, the paste-ready block,
 * manual verification and an honest `unsupported` status.
 */

import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { printUsage } from "../usage.js";
import { applyPlan, previewPlan, removePlan, type PlanPreview } from "../setup/changes.js";
import {
  detectClient,
  detectClients,
  formatDetectionReport,
  type DetectOptions,
} from "../setup/detect.js";
import {
  DEFAULT_SETUP_PROFILE,
  SETUP_PROFILES,
  genericCheck,
  genericPlan,
  isSetupProfile,
  unknownClientGuidance,
  type SetupProfile,
} from "../setup/generic.js";
import { adapterFor, resolveClient, type ClientRegistryEntry } from "../setup/registry.js";
import { graphifyCheckLine, graphifyStep } from "./setup/graphify.js";
import type {
  ClientAdapter,
  ClientDetection,
  ClientId,
  ClientScope,
  SetupEnv,
  SetupPlan,
} from "../setup/types.js";

export const SETUP_HELP = `te setup — connect one agent client to the local TeamEngage server

  te setup [--detect]                 which clients are here — installed, partial, absent
  te setup --detect --agent <name>    detection for one client only
  te setup --agent <name>             preview the setup — writes nothing
      --scope user|workspace          the registration scope (default: the client's preferred)
      --profile <p>                   the MCP profile the entry gets: coder (default),
                                      core, reviewer, planner, ops — never human or full
      --apply                         write the changes — asks on a tty, needs --yes otherwise
      --uninstall                     remove what the setup installed — same consent
      --check                         what is configured: a runnable server vs proof inside the client
      --no-graphify                   skip the graphify install step (default: install it)
      --yes                           the explicit consent a noninteractive apply needs
      --json                          a machine-readable report

a client with no adapter gets the generic path: the 'teamengage' stdio
entry merged into its documented config file. An unknown client gets the
command and arguments, the paste-ready block and an honest unsupported
status. Setup installs the MCP entry only — agent commands, dispatch and
human powers stay in ~/.teamengage/machine.yaml, untouched.
`;

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};

/** injectable seams — fixtures never touch the real home or PATH */
export interface SetupDeps {
  /** the world setup sees — home, workspaceRoot, teCommand */
  env?: SetupEnv;
  /** the dirs searched for client commands and `te` — defaults to PATH */
  pathDirs?: string[];
  /** adapters beyond the registry — a test's mock, or an unregistered client */
  adapters?: ReadonlyMap<ClientId, ClientAdapter>;
  /** default: stdin is a tty */
  interactive?: boolean;
  /** report sink — default: stdout */
  out?: (line: string) => void;
  /** the consent prompt — default: a readline y/N question */
  ask?: (question: string) => Promise<boolean>;
}

interface Target {
  kind: "ok" | "ambiguous" | "unknown";
  entry?: ClientRegistryEntry;
  adapter?: ClientAdapter;
  client?: ClientId;
  display?: string;
  scopes?: readonly ClientScope[];
  matches?: ClientRegistryEntry[];
}

function resolveTarget(name: string, deps: SetupDeps): Target {
  const res = resolveClient(name);
  if (res.kind === "ambiguous") return { kind: "ambiguous", matches: res.matches };
  const entry = res.kind === "ok" ? res.entry : undefined;
  const adapter = adapterFor(name, entry, deps.adapters);
  if (entry === undefined && adapter === undefined) return { kind: "unknown" };
  const rec = adapter?.record ?? entry!.record;
  return { kind: "ok", entry, adapter, client: rec.id, display: rec.display, scopes: rec.scopes };
}

function detectOne(t: Target, env: SetupEnv, opts?: DetectOptions): ClientDetection {
  return t.adapter !== undefined
    ? t.adapter.detect(env)
    : detectClient(env, t.entry!, opts);
}

function serverLine(plan: SetupPlan): string {
  const s = plan.server;
  return s.transport === "stdio"
    ? `server: stdio "${[s.command, ...(s.args ?? [])].join(" ")}"`
    : `server: ${s.transport} ${s.url}`;
}

function previewLines(
  t: Target,
  plan: SetupPlan,
  detection: ClientDetection,
  preview: PlanPreview,
): string[] {
  const lines = [
    `client: ${t.display} (${t.client})`,
    `host: ${detection.host}${detection.hits.length ? ` — ${detection.hits.map((h) => h.detail ?? h.where).join("; ")}` : ""}`,
  ];
  if (detection.ambiguous !== undefined) lines.push(`ambiguous: ${detection.ambiguous}`);
  lines.push(serverLine(plan), `scope: ${plan.scope}`, ...preview.lines);
  for (const a of preview.userActions) lines.push(`you must: ${a}`);
  return lines;
}

async function askYes(question: string, deps: SetupDeps): Promise<boolean> {
  if (deps.ask !== undefined) return deps.ask(question);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(question)).trim().toLowerCase();
    return a === "y" || a === "yes";
  } finally {
    rl.close();
  }
}

export async function setupCmd(
  args: string[],
  _home?: string,
  deps: SetupDeps = {},
): Promise<number> {
  const out = deps.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const interactive = deps.interactive ?? process.stdin.isTTY === true;
  const json = flag(args, "--json");
  /** human lines unless --json, which prints the structured report instead */
  const emit = (lines: string[], data?: Record<string, unknown>) => {
    if (json) {
      process.stdout.write(`${JSON.stringify(data ?? { lines }, null, 2)}\n`);
    } else {
      for (const l of lines) out(l);
    }
  };

  if (flag(args, "--help") || flag(args, "-h")) {
    printUsage(SETUP_HELP);
    return 0;
  }

  const detect = flag(args, "--detect");
  const apply = flag(args, "--apply");
  const uninstall = flag(args, "--uninstall");
  const check = flag(args, "--check");
  const noGraphify = flag(args, "--no-graphify");
  const yes = flag(args, "--yes");
  const agentName = opt(args, "--agent");
  const scopeArg = opt(args, "--scope");
  const profileArg = opt(args, "--profile");

  if (flag(args, "--agent") && (agentName === undefined || agentName.startsWith("--"))) {
    out("te setup: --agent needs a client name");
    return 2;
  }
  let profile: SetupProfile = DEFAULT_SETUP_PROFILE;
  if (profileArg !== undefined) {
    if (!isSetupProfile(profileArg)) {
      out(
        `te setup: --profile takes ${SETUP_PROFILES.join("|")} — 'human' and 'full' grant powers setup never installs`,
      );
      return 2;
    }
    profile = profileArg;
  }
  if (scopeArg !== undefined && scopeArg !== "user" && scopeArg !== "workspace") {
    out("te setup: --scope takes user|workspace");
    return 2;
  }
  if (apply && uninstall) {
    out("te setup: --apply and --uninstall are separate runs");
    return 2;
  }
  if ((apply || uninstall || check) && agentName === undefined) {
    out("te setup: --apply, --uninstall and --check need --agent <name>");
    return 2;
  }

  const env: SetupEnv = deps.env ?? { home: homedir(), workspaceRoot: process.cwd() };
  const detectOpts: DetectOptions = { pathDirs: deps.pathDirs };

  // --detect (or a bare `te setup`): the read-only report
  if (detect || agentName === undefined) {
    if (agentName !== undefined) {
      const t = resolveTarget(agentName, deps);
      if (t.kind === "ambiguous") {
        emit([`ambiguous '${agentName}' — could be: ${t.matches!.map((m) => m.record.id).join(", ")} — name one exactly`]);
        return 2;
      }
      if (t.kind === "unknown") {
        const g = unknownClientGuidance(env, agentName, profile, deps.pathDirs);
        emit(g.lines, { client: agentName, result: g.outcome });
        return 1;
      }
      const d = detectOne(t, env, detectOpts);
      emit(
        formatDetectionReport(env, [d]),
        { client: t.client, detection: d },
      );
      return 0;
    }
    const detections = detectClients(env, detectOpts);
    const lines = formatDetectionReport(env, detections);
    // adapters for clients the registry does not know get a line of their own
    for (const [id, adapter] of deps.adapters ?? new Map<ClientId, ClientAdapter>()) {
      if (detections.some((d) => d.client === id)) continue;
      const d = adapter.detect(env);
      if (d.host === "absent") continue;
      lines.push(`${d.client}  ${d.host} — ${d.hits.map((h) => `${h.kind} ${h.detail ?? h.where}`).join("; ")}`);
    }
    emit(lines, { detections });
    return 0;
  }

  const t = resolveTarget(agentName, deps);
  if (t.kind === "ambiguous") {
    emit([
      `ambiguous '${agentName}' — could be: ${t.matches!.map((m) => m.record.id).join(", ")} — name one exactly`,
    ]);
    return 2;
  }
  if (t.kind === "unknown") {
    const g = unknownClientGuidance(env, agentName, profile, deps.pathDirs);
    emit(g.lines, { client: agentName, result: g.outcome });
    return 1;
  }

  const scope = (scopeArg as ClientScope | undefined) ?? t.scopes![0];
  if (!t.scopes!.includes(scope)) {
    out(`te setup: ${t.display} has no ${scope} scope — it takes ${t.scopes!.join(" or ")}`);
    return 2;
  }
  if (scope === "workspace" && env.workspaceRoot === undefined) {
    out("te setup: --scope workspace needs a workspace root — run inside the project");
    return 2;
  }

  const plan: SetupPlan =
    t.adapter !== undefined ? t.adapter.plan(env, scope) : genericPlan(env, t.entry!, scope, profile);

  // --check: a runnable server, or proof inside the client — never both conflated
  if (check) {
    // the graphify line reports on its own, separate from the MCP connection
    const graphifyLines = noGraphify
      ? []
      : [graphifyCheckLine(env, t.client!, scope, { pathDirs: deps.pathDirs })];
    if (t.adapter?.verify !== undefined) {
      const o = t.adapter.verify(env);
      emit(
        [
          `client: ${t.display} (${t.client})`,
          `check: ${o.result} — ${o.note}`,
          ...(o.userActions ?? []).map((a) => `you must: ${a}`),
          ...graphifyLines,
        ],
        { client: t.client, scope, result: o },
      );
      return o.result === "verified" || o.result === "configured" ? 0 : 1;
    }
    if (t.entry !== undefined) {
      const c = genericCheck(env, t.entry, scope, deps.pathDirs);
      emit(
        [
          `client: ${t.display} (${t.client})`,
          ...c.lines,
          `result: ${c.outcome.result} — ${c.outcome.note}`,
          ...graphifyLines,
        ],
        { client: t.client, scope, result: c.outcome, configured: c.configured },
      );
      return c.outcome.result === "configured" ? 0 : 1;
    }
    emit([
      `client: ${t.display} (${t.client})`,
      "check: unsupported — this adapter has no verify and no documented file to probe",
    ]);
    return 1;
  }

  // preview — always computed and shown before anything writes
  const mode = uninstall ? "remove" : "apply";
  // the graphify step rides the same plan: its commands apply with the
  // client's changes, its informational lines print after the preview
  const graphify = noGraphify
    ? { changes: [], lines: [] as string[] }
    : graphifyStep(env, t.client!, scope, { pathDirs: deps.pathDirs, mode });
  const fullPlan: SetupPlan =
    graphify.changes.length === 0
      ? plan
      : { ...plan, changes: [...plan.changes, ...graphify.changes] };
  const detection = detectOne(t, env, detectOpts);
  const preview = previewPlan(env, fullPlan, { mode });
  const lines = [...previewLines(t, fullPlan, detection, preview), ...graphify.lines];

  if (!apply && !uninstall) {
    emit(lines, { client: t.client, scope, preview });
    return 0;
  }
  emit(lines, { client: t.client, scope, preview });

  // consent: --yes, or a tty answer; a noninteractive preview writes nothing
  const consent = yes
    ? true
    : interactive
      ? await askYes(`${uninstall ? "remove this integration" : "apply these changes"}? [y/N] `, deps)
      : false;
  if (!consent) {
    out(
      interactive
        ? "cancelled — nothing was written"
        : "noninteractive: nothing was written — re-run with --yes to apply",
    );
    return 1;
  }

  const report =
    mode === "remove" ? removePlan(env, fullPlan, {}) : applyPlan(env, fullPlan, {});
  const reportLines = report.outcomes.map((o) => `${o.state}: ${o.note}`);
  if (report.backupDir !== undefined) reportLines.push(`backup: ${report.backupDir}`);
  reportLines.push(`result: ${report.result}`);
  for (const a of report.userActions) reportLines.push(`you must: ${a}`);
  if (mode === "apply" && !report.cancelled) {
    reportLines.push(
      `the server is runnable once the client reloads — 'te setup --agent ${t.client} --check' reports what is proven inside the client`,
    );
  }
  emit(reportLines, {
    client: t.client,
    scope,
    result: report.result,
    outcomes: report.outcomes,
    backupDir: report.backupDir,
    userActions: report.userActions,
  });
  return report.result === "configured" ? 0 : 1;
}
