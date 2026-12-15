import { resolve, sep } from "node:path";
import { printUsage } from "../usage.js";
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
  print the effective policy and what set each field
  --ws <name>   the workspace (default: the cwd's, or the only one)
  --json        print the raw result
`;

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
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

export async function policyCmd(args: string[], home?: string): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "--help" || cmd === "-h" || !cmd) {
    printUsage(USAGE);
    return cmd ? 0 : 4;
  }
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
