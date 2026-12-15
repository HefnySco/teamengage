import { daemonApi } from "../client.js";
import { printUsage } from "../usage.js";

/**
 * `te focus <session> [<workspace>[/<app>,...]] [--lock|--unlock|--clear]`
 * (TE-0795): the human pins, locks, unlocks or clears a live session's
 * focus — the area its search, query, next and propose default to. The
 * Team page's seat control lands on the same POST /api/sessions/:id/focus.
 * <session> is the session id; an agent name or a unique id prefix works
 * too. Without a workspace argument one of --lock/--unlock/--clear must
 * name the change; --clear needs no workspace at all.
 */

const USAGE = `usage: te focus <session> [<workspace>[/<app>,...]] [--lock|--unlock|--clear] [--json]
  set or change a live session's focus — the workspace and Apps it works in
  <session>     session id, agent name, or a unique id prefix
  <workspace>   a registered workspace name; /<app>,<app> pins Apps inside it
  --lock        refuse later agent changes to the focus
  --unlock      let the agent change its focus again
  --clear       remove the focus entirely
`;

interface SessionRow {
  id: string;
  agent: string;
  machine: string;
  focus?: { workspace: string; apps?: string[]; locked?: boolean; set_by?: string; set_at?: string } | null;
}

const flag = (args: string[], n: string) => args.includes(n);

/** Positional args: everything that is not a flag or a flag's value. */
function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

/** "ws/app1,app2" → { workspace: "ws", apps: ["app1","app2"] }; bare "ws" → apps []. */
function parseTarget(text: string): { workspace: string; apps: string[] } {
  const slash = text.indexOf("/");
  if (slash === -1) return { workspace: text.trim(), apps: [] };
  const workspace = text.slice(0, slash).trim();
  const apps = text
    .slice(slash + 1)
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  return { workspace, apps };
}

async function resolveSession(needle: string, home?: string): Promise<SessionRow> {
  const rows = (await daemonApi("GET", "/api/sessions", undefined, home)) as SessionRow[];
  const exact = rows.find((s) => s.id === needle);
  if (exact) return exact;
  const byAgent = rows.filter((s) => s.agent.toLowerCase() === needle.toLowerCase());
  if (byAgent.length === 1) return byAgent[0];
  const byPrefix = rows.filter((s) => s.id.startsWith(needle));
  if (byPrefix.length === 1) return byPrefix[0];
  if (byAgent.length + byPrefix.length > 1) {
    const names = [...byAgent, ...byPrefix].map((s) => s.id).join(", ");
    throw new Error(`session '${needle}' is ambiguous — matches ${names}`);
  }
  throw new Error(`no live session '${needle}'`);
}

function focusText(focus: SessionRow["focus"]): string {
  if (!focus) return "no focus";
  const apps = focus.apps?.length ? ` / ${focus.apps.join(", ")}` : "";
  return `${focus.workspace}${apps}${focus.locked ? " (locked)" : ""}`;
}

export async function focusCmd(args: string[], home?: string): Promise<number> {
  if (flag(args, "--help") || flag(args, "-h")) {
    printUsage(USAGE);
    return 0;
  }
  const json = flag(args, "--json");
  const ops = [flag(args, "--lock") && "lock", flag(args, "--unlock") && "unlock", flag(args, "--clear") && "clear"].filter(
    Boolean,
  ) as string[];
  if (ops.length > 1) {
    process.stderr.write(`te focus: --lock, --unlock and --clear exclude each other\n`);
    return 4;
  }
  const pos = positionals(args);
  const [who, target] = pos;
  if (!who) {
    printUsage(USAGE);
    return 4;
  }
  if (ops.includes("clear") && target) {
    process.stderr.write(`te focus: --clear takes no workspace — drop the '${target}' argument\n`);
    return 4;
  }
  if (!target && ops.length === 0) {
    process.stderr.write(`te focus: nothing to do — give a workspace[/app,...] or --lock/--unlock/--clear\n`);
    return 4;
  }
  try {
    const session = await resolveSession(who, home);
    const body: Record<string, unknown> = {};
    if (ops.includes("clear")) {
      body.clear = true;
    } else {
      if (target) {
        const t = parseTarget(target);
        if (!t.workspace) throw new Error(`bad focus target '${target}'`);
        body.workspace = t.workspace;
        body.apps = t.apps;
      }
      if (ops.includes("lock")) body.locked = true;
      if (ops.includes("unlock")) body.locked = false;
    }
    const r = (await daemonApi(
      "POST",
      `/api/sessions/${encodeURIComponent(session.id)}/focus`,
      body,
      home,
    )) as { id: string; focus: SessionRow["focus"] };
    if (json) return console.log(JSON.stringify(r, null, 2)), 0;
    console.log(`${r.id}: ${focusText(r.focus)}`);
    return 0;
  } catch (e) {
    process.stderr.write(`te focus: ${(e as Error).message}\n`);
    return 1;
  }
}
