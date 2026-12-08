import { spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { daemonApi, ensureDaemon } from "../client.js";
import { printUsage } from "../usage.js";
import { expandTilde, loadMachineConfig, teHome } from "../../core/config/config.js";
import { RunConfig } from "../../core/model/workspace.js";
import { agentName } from "../../core/dispatch/selector.js";
import { DRAFT_STATUS, REVIEW_STATUS } from "../pack.js";
import { repoSkillsDir, survey } from "./skills.js";

/**
 * `te advise` (TE-0364) — the human's daily advice. With no flag it prints
 * the advice the advisor stored (GET /api/advice), one group for each
 * recommended action and a last group for the inbox items that have none.
 * `--run` starts the machine's run.advisor command once over the inbox —
 * the advisor is an external agent CLI (the same pattern as run.coder and
 * run.reviewer); the daemon stores the text, it never calls a model.
 */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `ws=${encodeURIComponent(w)}` : "";
};

const ADVISE_HELP = `te advise — the daily advice: what to accept, approve, drop and answer

  te advise          print the current advice — one group per action, the
                     items with no advice last
  te advise --run    start this machine's advisor agent (run.advisor in
                     ~/.teamengage/machine.yaml); it reads the inbox and
                     stores one recommendation per item
  --ws <name>        pick a workspace
`;

interface AdviceRecord {
  item: string;
  action: string;
  plain: string;
  reason: string;
  risk: "low" | "medium" | "high";
  option?: string;
  at: string;
}

interface Inbox {
  drafts?: string[];
  questions?: Array<{ id: string }>;
  reviews?: string[];
  claims?: Array<{ item: string }>;
  drop_flags?: Array<{ id: string; status?: string }>;
  dispatch_blocks?: Array<{ id: string; status?: string }>;
  pending_lessons?: Array<{ n: number }>;
}

/**
 * The group order the human reads: the recorded action name is the pack's
 * transition name, the printed label is the plain word for it — a record
 * under approve_plan groups as "approve", one under unflag_drop as "keep".
 * Other actions keep their recorded name and sort after these.
 */
const GROUP_ORDER: Array<[string, string]> = [
  ["accept", "accept"],
  ["approve_plan", "approve"],
  ["drop", "drop"],
  ["answer", "answer"],
  ["unflag_drop", "keep"],
  ["lessons", "lessons"],
];

const groupLabel = (action: string): string =>
  GROUP_ORDER.find(([a]) => a === action)?.[1] ?? action;

/** The item ids that wait for the human — the inbox entries an advisor advises on. */
export function inboxItemIds(inbox: Inbox): Map<string, string> {
  const ids = new Map<string, string>();
  for (const id of inbox.drafts ?? []) ids.set(id, DRAFT_STATUS);
  for (const q of inbox.questions ?? []) ids.set(q.id, "question");
  for (const id of inbox.reviews ?? []) ids.set(id, REVIEW_STATUS);
  for (const c of inbox.claims ?? []) ids.set(c.item, "claim conflict");
  for (const d of inbox.drop_flags ?? []) ids.set(d.id, d.status ?? "drop flagged");
  for (const d of inbox.dispatch_blocks ?? []) ids.set(d.id, d.status ?? "dispatch blocked");
  for (const l of inbox.pending_lessons ?? []) ids.set(`lesson:${l.n}`, "pending lesson");
  return ids;
}

/** One advice line: the item, the plain text, the risk and the reason. */
const adviceLine = (r: AdviceRecord): string =>
  `  ${r.item}  ${r.plain}${r.option ? ` → ${r.option}` : ""} — risk ${r.risk} — ${r.reason}`;

/** The ordered groups: known actions first, the rest sorted, then the items with none. */
export function adviceGroups(
  grouped: Record<string, AdviceRecord[]>,
  waiting: Map<string, string>,
): Array<{ label: string; lines: string[] }> {
  const advised = new Set<string>();
  const out: Array<{ label: string; lines: string[] }> = [];
  const keys = Object.keys(grouped);
  const ordered = [
    ...GROUP_ORDER.map(([a]) => a).filter((a) => keys.includes(a)),
    ...keys.filter((a) => !GROUP_ORDER.some(([k]) => k === a)).sort(),
  ];
  for (const action of ordered) {
    const recs = grouped[action] ?? [];
    for (const r of recs) advised.add(r.item);
    out.push({ label: groupLabel(action), lines: recs.map(adviceLine) });
  }
  const none = [...waiting].filter(([id]) => !advised.has(id));
  out.push({
    label: "no advice",
    lines: none.map(([id, why]) => `  ${id}  (${why})`),
  });
  return out;
}

async function printAdvice(args: string[], home?: string): Promise<number> {
  const q = wsQ(args);
  const grouped = (await daemonApi(
    "GET",
    `/api/advice${q ? `?${q}` : ""}`,
    undefined,
    home,
  )) as Record<string, AdviceRecord[]>;
  const inbox = (await daemonApi(
    "GET",
    `/api/inbox${q ? `?${q}` : ""}`,
    undefined,
    home,
  )) as Inbox;
  const groups = adviceGroups(grouped, inboxItemIds(inbox));
  const anyAdvice = Object.keys(grouped).length > 0;
  const anyWaiting = inboxItemIds(inbox).size > 0;
  if (!anyAdvice && !anyWaiting) {
    console.log("nothing waits for you");
    return 0;
  }
  for (const g of groups) {
    if (!g.lines.length && g.label !== "no advice") continue;
    if (g.label === "no advice" && !g.lines.length) continue;
    console.log(g.label);
    for (const l of g.lines) console.log(l);
    console.log("");
  }
  if (!anyAdvice) console.log("no advice yet — run te advise --run");
  return 0;
}

/** The model id a command declares (`--model x` or `--model=x`) — same rule as the reviewer's. */
const commandModel = (cmd: string): string | undefined =>
  /(?:^|\s)--?model(?:=|\s+)(\S+)/.exec(cmd)?.[1];

/**
 * TE-0411 — the preflight `te advise --run` runs before it mints the
 * advisor's session. The first run on a fresh machine fails silently
 * otherwise: the session is minted, the agent CLI is missing or the
 * te-advise skill was never linked into its skills dir, and the run only
 * shows as dead in the log. Every gap is collected and reported in one
 * message; an empty list means the setup is complete.
 */

/** The skills dir an agent CLI reads — the same dirs `te skills` manages. */
export function agentSkillsDir(agent: string, home: string): string | undefined {
  switch (agent.toLowerCase()) {
    case "claude":
      return join(home, ".claude", "skills");
    case "devin":
      return join(home, ".config", "devin", "skills");
    case "windsurf":
      return join(home, ".codeium", "windsurf", "skills");
    default:
      return undefined;
  }
}

const executable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The command's first word resolves on PATH or as an executable path. */
export function binaryOnPath(cmd: string, home: string): boolean {
  const bin = expandTilde(cmd.trim().split(/\s+/)[0] ?? "", home);
  if (!bin) return false;
  if (bin.includes("/")) return executable(bin);
  return (process.env.PATH ?? "")
    .split(delimiter)
    .some((dir) => dir !== "" && executable(join(dir, bin)));
}

/** `te skills --check` scoped to one agent dir: any skill not a live link is drift. */
function skillsDrift(agentDir: string): boolean {
  if (!existsSync(agentDir)) return true;
  try {
    return survey([agentDir], repoSkillsDir()).some((r) => r.state !== "linked");
  } catch {
    return false; // the repo's skills dir is unreadable — nothing to compare against
  }
}

export function agentCommandPreflight(
  cmd: string,
  role: string,
  home: string,
): string[] {
  const gaps: string[] = [];
  if (!binaryOnPath(cmd, home)) {
    gaps.push(
      `${role} binary '${cmd.trim().split(/\s+/)[0]}' is not on PATH — install it or fix run.${role} in ~/.teamengage/machine.yaml`,
    );
  }
  const skillsDir = agentSkillsDir(agentName(cmd), home);
  if (skillsDir !== undefined && skillsDrift(skillsDir)) {
    gaps.push(`the te-* skills are not linked into ${skillsDir} — run 'te skills --install'`);
  }
  return gaps;
}

/** One line per setup gap the advisor run needs fixed; empty means clean. */
export function advisorPreflight(cfg: RunConfig, home: string): string[] {
  if (!cfg.advisor) {
    return [
      "1. set run.advisor in ~/.teamengage/machine.yaml — the agent CLI that writes the advice, e.g.\n\n" +
        '     run:\n       advisor: claude -p "$TE_PROMPT" --model sonnet\n\n' +
        "   the advisor's model must differ from the model that submitted an item — a same-model advise is refused\n" +
        "2. run 'te skills --install' so the advisor's agent finds the te-advise skill",
    ];
  }
  return agentCommandPreflight(cfg.advisor, "advisor", home);
}

/** The advisor's prompt: names the te-advise skill, carries the minted session. */
export function advisorPrompt(base: string, token: string): string {
  return (
    `Use the te-advise skill to write today's advice. ` +
    `You are already registered — do NOT call hello; send the header "X-TE-Session: ${token}" on every call. ` +
    `Read GET /api/inbox, read the brief of each entry, verify the item's claim against its evidence, ` +
    `then call advise for each entry. Write a ## Simple text with the simple call for an item that has none. ` +
    `Advise on each pending lesson too — advise lesson:<n> with action accept, merge (option names the existing line, e.g. "#domain:3") or drop. ` +
    `You only advise — never accept, approve, answer or drop; the human decides. ` +
    `The TeamEngage daemon is at ${base}/agent (plain HTTP). ` +
    `Never edit .teamengage/ files or te: lines, never git push, never approve or accept — the human does.\n` +
    `Final reply: exactly one line — "advice written: <n> item(s)".`
  );
}

async function runAdvisor(args: string[], home?: string): Promise<number> {
  const cfg = RunConfig.parse(loadMachineConfig(home).run ?? {});
  const gaps = advisorPreflight(cfg, home ?? homedir());
  if (!cfg.advisor || gaps.length) {
    process.stderr.write(
      `te advise --run: setup needed before the first run\n\n${gaps.map((g) => `  ${g}`).join("\n")}\n`,
    );
    return 1;
  }
  const { port } = await ensureDaemon(home);
  const base = `http://127.0.0.1:${port}`;
  const ws = (await daemonApi("GET", `/api/workspace?${wsQ(args)}`, undefined, home)) as {
    name: string;
    root: string;
    machine: string;
  };
  // mint the advisor's session — the model the command declares goes on it,
  // so the daemon's different-model rule (same as the reviewer's) applies
  const name = `${agentName(cfg.advisor)}-advise`;
  const res = await fetch(`${base}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent: name,
      label: "advise",
      adopt: false,
      workspace: ws.name,
      ...(commandModel(cfg.advisor) ? { model: commandModel(cfg.advisor) } : {}),
    }),
  });
  const text = await res.text();
  const token = /^token (\S+)/m.exec(text)?.[1];
  if (!res.ok || !token) {
    process.stderr.write(`te advise --run: hello failed: ${text.split("\n")[0]}\n`);
    return 1;
  }
  const bye = () =>
    fetch(`${base}/agent/bye`, { method: "POST", headers: { "x-te-session": token } }).catch(
      () => {},
    );
  const logDir = join(teHome(home), "runs", ws.name);
  mkdirSync(logDir, { recursive: true });
  const log = join(logDir, `advise-${Date.now()}.log`);
  const out = createWriteStream(log);
  const cmd = cfg.advisor;
  const script = cmd.includes("TE_PROMPT") ? cmd : `${cmd} "$TE_PROMPT"`;
  console.log(`▶ advise on ${ws.machine} · ${ws.name} — ${name} (log ${log})`);
  const code = await new Promise<number>((resolve) => {
    const child = spawn("bash", ["-c", script], {
      cwd: ws.root,
      env: {
        ...process.env,
        TE_PROMPT: advisorPrompt(base, token),
        TE_SESSION: token,
        TE_WS: ws.name,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    child.on("exit", (c) => resolve(c ?? 1));
    process.on("SIGINT", () => child.kill("SIGINT"));
  });
  await bye();
  if (code !== 0) {
    process.stderr.write(`te advise --run: advisor exited ${code} — log ${log}\n`);
    return code;
  }
  return printAdvice(args, home);
}

export async function adviseCmd(args: string[], home?: string): Promise<number> {
  if (flag(args, "--help") || flag(args, "-h")) {
    printUsage(ADVISE_HELP);
    return 0;
  }
  if (flag(args, "--run")) return runAdvisor(args, home);
  return printAdvice(args, home);
}
