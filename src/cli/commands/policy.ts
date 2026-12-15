import { resolve, sep } from "node:path";
import { printUsage } from "../usage.js";
import { daemonApi } from "../client.js";
import {
  expandTilde,
  loadRegistry,
  resolveWorkspace,
  resolveWorkspaceByName,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import { Index } from "../../core/index/index.js";
import { APPS_PACK } from "../../core/pack/load.js";
import {
  effectivePolicy,
  type AppNameLookup,
  type EffectivePolicy,
  type PolicyItem,
  type PolicyWorkspace,
} from "../../core/policy/policy.js";

/**
 * `te policy show <item|app>` (TE-0797): the effective delegation policy
 * of an item — the strictest value per field over its resolved Apps,
 * their app_groups and its domain policies — or of one App alone, with
 * the App, group, domain or workspace default that set each field.
 * Read-only; computes from the plans files, no daemon needed.
 * TE-0802 adds `set`/`clear` on the same command.
 */

const USAGE = `usage: te policy show <item|app> [--ws <name>] [--json]
       te policy set <target> [--ws <name>] [--json] <field>=<value>...
       te policy clear <target> [--ws <name>] [--json]
  show prints the effective policy and what set each field
  set/clear change an App's (id, alias or repo), a group:<name>'s or a
    #domain's delegation policy in workspace.yaml — through the daemon,
    so every changed field records a D-record. Human-only.
  fields: autonomy=<level>, min_tier=<tier>, review=<quick|deep>;
    an empty value (<field>=) removes an optional field
  --ws <name>   the workspace (default: the cwd's, or the only one)
  --json        print the raw result
`;

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const wsQuery = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};

function workspaceFor(args: string[], home?: string): LoadedWorkspace {
  const named = opt(args, "--ws");
  if (named) return resolveWorkspaceByName(named, { home });
  const registry = loadRegistry(home);
  const entries = Object.values(registry.workspaces);
  const cwd = resolve(process.cwd());
  const inside = entries.find((w) => {
    const root = resolve(expandTilde(w.root, home));
    return cwd === root || cwd.startsWith(root + sep);
  });
  if (inside) return resolveWorkspace(inside.root, { home });
  if (entries.length === 1) return resolveWorkspace(entries[0].root, { home });
  throw new Error("usage: pass --ws <workspace> (no workspace is implicit here)");
}

const policyWorkspace = (ws: LoadedWorkspace): PolicyWorkspace => ({
  autonomy: ws.config.autonomy,
  app_policies: ws.config.app_policies,
  app_groups: ws.config.app_groups,
  domain_policies: ws.config.domain_policies,
});

/** node id → [id, ...aliases] for every App document node the index holds. */
function appNameLookup(index: Index): AppNameLookup {
  const names = new Map<string, string[]>();
  for (const it of index.items.values()) {
    if ((it.pack ?? index.pack) !== APPS_PACK || it.meta.type !== "app") continue;
    const m = it.meta as unknown as Record<string, unknown>;
    names.set(it.meta.id, [
      it.meta.id,
      ...(Array.isArray(m.aliases)
        ? m.aliases.filter((a): a is string => typeof a === "string")
        : []),
    ]);
  }
  return (id) => names.get(id) ?? [id];
}

interface AppNode {
  id: string;
  repo?: string;
  aliases: string[];
  domains?: string[];
}

function appNodes(index: Index): AppNode[] {
  const out: AppNode[] = [];
  for (const it of index.items.values()) {
    if ((it.pack ?? index.pack) !== APPS_PACK || it.meta.type !== "app") continue;
    const m = it.meta as unknown as Record<string, unknown>;
    out.push({
      id: it.meta.id,
      repo: typeof m.repo === "string" ? m.repo : undefined,
      aliases: Array.isArray(m.aliases)
        ? m.aliases.filter((a): a is string => typeof a === "string")
        : [],
      domains: it.meta.domains,
    });
  }
  return out;
}

const appMatches = (app: AppNode, key: string) => {
  const k = key.trim().toLowerCase();
  return (
    app.id.toLowerCase() === k ||
    (app.repo ?? "").toLowerCase() === k ||
    app.aliases.some((a) => a.toLowerCase() === k)
  );
};

interface PolicyReport {
  target: string;
  kind: "item" | "app";
  item?: string;
  app?: string;
  policy: EffectivePolicy;
  default_autonomy: string;
}

function sourceText(policy: EffectivePolicy): Record<string, string> {
  const fmt = (f?: { value: string; sources: { kind: string; name: string }[] }) =>
    f === undefined
      ? "(unset)"
      : `${f.value} — ${f.sources.map((s) => `${s.kind} ${s.name}`).join(", ")}`;
  return {
    autonomy: fmt(policy.autonomy),
    min_tier: fmt(policy.min_tier),
    review: fmt(policy.review),
  };
}

/** TE-0802: the daemon's answer to a policy set/clear. */
interface PolicyChangeResult {
  target: string;
  kind: string;
  keys: string[];
  changes: { field: string; old?: string; new?: string }[];
  decisions: string[];
}

/**
 * TE-0802: `te policy set|clear` — the human's policy edit through the
 * daemon (human-only route; an agent's TE_SESSION is refused). set takes
 * `<field>=<value>` pairs; an empty value removes an optional field.
 */
async function policyWriteCmd(
  verb: "set" | "clear",
  rest: string[],
  home?: string,
): Promise<number> {
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--ws") i++;
    else if (!rest[i].startsWith("-")) positional.push(rest[i]);
  }
  const target = positional[0];
  if (!target || (verb === "set" && positional.length < 2)) {
    printUsage(USAGE);
    return 4;
  }
  const fields: Record<string, string> = {};
  if (verb === "set") {
    for (const spec of positional.slice(1)) {
      const eq = spec.indexOf("=");
      if (eq < 1) {
        process.stderr.write(
          `te policy set: '${spec}' is not <field>=<value> — fields: autonomy, min_tier, review\n`,
        );
        return 4;
      }
      fields[spec.slice(0, eq).trim()] = spec.slice(eq + 1);
    }
    if (!Object.keys(fields).length) {
      printUsage(USAGE);
      return 4;
    }
  }
  let r: PolicyChangeResult;
  try {
    r = (await daemonApi(
      "POST",
      `/api/policy/${verb}${wsQuery(rest)}`,
      verb === "set" ? { target, fields } : { target },
      home,
    )) as PolicyChangeResult;
  } catch (e) {
    process.stderr.write(`te policy ${verb}: ${(e as Error).message}\n`);
    return 1;
  }
  if (flag(rest, "--json")) {
    process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`policy ${verb}: ${r.target} (${r.kind})\n`);
  for (const c of r.changes) {
    process.stdout.write(`  ${c.field}: ${c.old ?? "(unset)"} → ${c.new ?? "(unset)"}\n`);
  }
  if (r.keys.length > 1) process.stdout.write(`  keys: ${r.keys.join(", ")}\n`);
  if (r.decisions.length) {
    process.stdout.write(
      `  recorded ${r.decisions.join(", ")} — te why ${r.decisions[0]}\n`,
    );
  }
  return 0;
}

export async function policyCmd(args: string[], home?: string): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "--help" || cmd === "-h" || !cmd) {
    printUsage(USAGE);
    return cmd ? 0 : 4;
  }
  if (cmd === "set" || cmd === "clear") return policyWriteCmd(cmd, rest, home);
  if (cmd !== "show") {
    printUsage(USAGE);
    return 4;
  }
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--ws") i++;
    else if (!rest[i].startsWith("-")) positional.push(rest[i]);
  }
  const target = positional[0];
  if (!target) {
    printUsage(USAGE);
    return 4;
  }
  const ws = workspaceFor(rest, home);
  const index = await Index.load(ws.plansDir);
  const pws = policyWorkspace(ws);
  const names = appNameLookup(index);

  let report: PolicyReport;
  const item = index.items.get(target.toUpperCase());
  if (item) {
    const policyItem: PolicyItem = {
      apps: item.resolved_apps,
      domains: item.meta.domains,
      cross_cutting: item.cross_cutting !== undefined,
    };
    report = {
      target,
      kind: "item",
      item: item.meta.id,
      policy: effectivePolicy(policyItem, pws, names),
      default_autonomy: pws.autonomy === "solo" ? "auto_accept" : "approve_each",
    };
  } else {
    const matches = appNodes(index).filter((a) => appMatches(a, target));
    if (matches.length > 1) {
      process.stderr.write(
        `te policy: '${target}' matches ${matches.length} Apps — use the App id\n`,
      );
      return 1;
    }
    const app = matches[0];
    if (!app) {
      process.stderr.write(
        `te policy: '${target}' is not an item or an App in ${ws.name} — try --ws <name>\n`,
      );
      return 1;
    }
    report = {
      target,
      kind: "app",
      app: app.id,
      policy: effectivePolicy(
        { apps: [app.id], domains: app.domains, cross_cutting: false },
        pws,
        names,
      ),
      default_autonomy: pws.autonomy === "solo" ? "auto_accept" : "approve_each",
    };
  }

  if (flag(rest, "--json")) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return 0;
  }
  const who = report.kind === "item" ? report.item! : `app ${report.app}`;
  process.stdout.write(`policy: ${who}\n`);
  for (const [field, text] of Object.entries(sourceText(report.policy))) {
    process.stdout.write(`  ${field}: ${text}\n`);
  }
  process.stdout.write(
    `  default: ${report.default_autonomy} (workspace autonomy '${ws.config.autonomy}')\n`,
  );
  return 0;
}
