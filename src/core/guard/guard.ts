import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readFileSync } from "node:fs";
import { readTeTag, globToRegExp, SIMPLE_SUFFIX } from "../files/source.js";
import { PACK } from "../model/index.js";
import { teHome, type LoadedWorkspace } from "../config/config.js";
import { loadApps } from "../ops/apps.js";
import { routeChat, type RouteResult, type RouteWorkspace } from "../route/route.js";
import { openerSkillFor } from "../skills/generated.js";

/**
 * Agent guard (Claude Code PreToolUse / SessionStart hooks, `te guard`).
 * Written rules get ignored; this enforces the ones that protect tracking:
 *
 * - nothing writes under a workspace's plans dir (`.teamengage/`)
 * - in overlay workspaces, task files are never created by hand (propose),
 *   their `te:` line is never changed or removed, and edits to them are
 *   additive (every existing line survives, in order)
 * - shell commands don't write into the plans dir, edit task files in place
 *   (sed -i …), move files into done/, or git push from a workspace
 *
 * Pure: file reads are injected. Anything it can't decide is allowed — a
 * guard bug must never brick the agent.
 */

export interface GuardWorkspace {
  name: string;
  root: string;
  plansDir: string;
  overlay: boolean;
  ignore: string[];
}

export interface ToolUse {
  tool_name: string;
  tool_input: Record<string, unknown>;
  cwd?: string;
}

export type ReadFile = (abs: string) => string | null;

const within = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);

function wsFor(abs: string, wss: GuardWorkspace[]): GuardWorkspace | undefined {
  // innermost root wins when workspaces nest
  return wss.filter((w) => within(abs, w.root)).sort((a, b) => b.root.length - a.root.length)[0];
}

const rel = (ws: GuardWorkspace, abs: string) => abs.slice(ws.root.length + 1).split(sep).join("/");

/** Every line of `before` still present in `after`, in order. */
export function isAdditive(before: string, after: string): boolean {
  const a = after.split(/\r?\n/);
  let j = 0;
  for (const line of before.split(/\r?\n/)) {
    while (j < a.length && a[j] !== line) j++;
    if (j === a.length) return false;
    j++;
  }
  return true;
}

/** File text after an Edit / MultiEdit, or null when an edit doesn't apply. */
function applyEdits(text: string, edits: Array<Record<string, unknown>>): string | null {
  let out = text;
  for (const e of edits) {
    const from = String(e.old_string ?? "");
    const to = String(e.new_string ?? "");
    if (!from) return null;
    if (!out.includes(from)) return null; // the tool itself will fail — let it
    out = e.replace_all ? out.split(from).join(to) : out.replace(from, () => to);
  }
  return out;
}

const PLANS_MSG =
  "files under .teamengage/ belong to TeamEngage — change state with the te tools " +
  "(claim, log, ask, submit, propose), never by editing tracking files";

/**
 * The `## ` headings whose bodies only the daemon writes — every
 * section-kind record stream the pack declares (`## Thoughts`, `## Log`,
 * `## Evidence` …). Hand edits inside one are refused even when additive.
 */
const MANAGED_SECTION_HEADS = new Set(
  (PACK.records ?? [])
    .map((r) => r.storage)
    .filter((s) => s?.kind === "section" && s.section)
    .map((s) => s!.section!.toLowerCase()),
);

/** Heading → body map of the `## ` sections in a task-file text (outside code fences). */
function sectionBodies(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let fence = false;
  let head: string | undefined;
  let buf: string[] = [];
  const flush = () => {
    if (head !== undefined) out.set(head, buf.join("\n"));
    buf = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence ? /^##\s+(.+?)\s*$/.exec(line)?.[1]?.toLowerCase() : undefined;
    if (h !== undefined) {
      flush();
      head = h;
    } else buf.push(line);
  }
  flush();
  return out;
}

/**
 * The managed `## ` heading a task-file write creates or changes, or null.
 * A body's content difference counts; a managed heading `after` gained
 * (`before` had none) counts too.
 */
function managedSectionEdit(before: string, after: string): string | null {
  const b = sectionBodies(before);
  const a = sectionBodies(after);
  for (const [h, body] of a) {
    if (MANAGED_SECTION_HEADS.has(h) && (!b.has(h) || b.get(h) !== body)) return h;
  }
  return null;
}

/** Decide one file write. Returns a deny reason, or null to allow. */
function checkWrite(
  abs: string,
  next: (before: string | null) => string | null,
  wss: GuardWorkspace[],
  read: ReadFile,
): string | null {
  const ws = wsFor(abs, wss);
  if (!ws) return null;
  if (within(abs, ws.plansDir)) return `${rel(ws, abs)}: ${PLANS_MSG}.`;
  if (!ws.overlay || !abs.toLowerCase().endsWith(".md")) return null;
  const r = rel(ws, abs);
  if (ws.ignore.some((g) => globToRegExp(g).test(r))) return null;

  const before = read(abs);
  if (before === null && SIMPLE_SUFFIX.test(r)) {
    return `${r}: plain-English (STE) versions are written with the simple tool (simple <id> {text}) — it creates, tags and links the file.`;
  }
  if (before === null) {
    return (
      `${r}: task files are created with propose (it writes the file from the template and ` +
      `tracks it) — never by hand. Notes or findings: propose a review/spike item, or append ` +
      `to an existing task's "## Notes".`
    );
  }
  const tag = readTeTag(before);
  if (!tag) return null; // not a tracked task file
  const after = next(before);
  if (after === null) return null;
  if (readTeTag(after) !== tag) {
    return `${r}: never change or remove the "te: ${tag}" frontmatter line — it is how TeamEngage tracks this task.`;
  }
  const managed = managedSectionEdit(before, after);
  if (managed !== null) {
    return (
      `${r}: "## ${managed}" is a managed section — its lines are written by the agent calls ` +
      `(think ${tag} {option, verdict, reason} for a thought), never a hand edit.`
    );
  }
  if (!isAdditive(before, after)) {
    return (
      `${r} is task ${tag}: edits must be additive — append to "## Acceptance" or "## Notes", ` +
      `keep every existing line, and record the edit with log ${tag}. ` +
      `If existing text is wrong, ask the human (ask ${tag}).`
    );
  }
  return null;
}

// shell heuristics ----------------------------------------------------------

// commands that modify files; redirects count only when they target .teamengage/
const WRITE_VERB = /(^|[\s;&|(])(rm|mv|cp|tee|touch|truncate|install|ln|git\s+(rm|mv|checkout|restore))\s|\bsed\s+(-[a-zA-Z]*i|--in-place)|\bperl\s+-[a-zA-Z]*i/;
const IN_PLACE = /\bsed\s+(-[a-zA-Z]*i|--in-place)|\bperl\s+-[a-zA-Z]*i|\bawk\s+-i\s+inplace/;
const MOVE = /(^|[\s;&|(])(git\s+mv|mv)\s/;
const PUSH = /(^|[\s;&|(])git(\s+-C\s+\S+)?\s+push\b/;

function checkBash(cmd: string, cwd: string | undefined, wss: GuardWorkspace[]): string | null {
  const absCwd = cwd ? resolve(cwd) : undefined;
  const here = absCwd ? wsFor(absCwd, wss) : undefined;
  for (const ws of wss) {
    // the command runs inside the workspace, names its root, or (from a
    // parent dir such as drone_engage/) names it relatively ("Tasks/…")
    const below = absCwd && within(ws.root, absCwd) && ws.root !== absCwd ? relative(absCwd, ws.root) : undefined;
    const mentions = cmd.includes(ws.root) || here === ws || (below !== undefined && cmd.includes(`${below}/`));
    if (!mentions) continue;
    // only paths that resolve into THIS workspace's plans dir count —
    // ~/.teamengage (the per-machine dir) or another tree's never do
    const intoPlans = (token: string) => {
      const p = token.replace(/^['"]|['"]$/g, "");
      if (p.startsWith("~") || p.startsWith("$")) return false;
      const abs = isAbsolute(p) ? resolve(p) : absCwd ? resolve(absCwd, p) : undefined;
      return abs !== undefined && within(abs, ws.plansDir);
    };
    const planTokens = (cmd.match(/[^\s|;&<>()]*\.teamengage\/?[^\s|;&<>()]*/g) ?? []).filter(intoPlans);
    const redirectTargets = [...cmd.matchAll(/>>?\s*([^\s|;&]+)/g)].map((m) => m[1]);
    if (redirectTargets.some(intoPlans) || (planTokens.length && WRITE_VERB.test(cmd))) {
      return `this command writes under ${ws.name}'s .teamengage/: ${PLANS_MSG}. (Only reading? Use the Read tool.)`;
    }
    if (!ws.overlay) continue;
    if (MOVE.test(cmd) && /(^|[\s/'"])done\/?(\s|$|['"])|\/done\//.test(cmd)) {
      return "never move task files into done/ — status lives in TeamEngage; submit, and the human moves files.";
    }
    // an in-place editor plus a .md path that resolves into this workspace
    // (not a .md mentioned elsewhere in the same command line)
    const mdInWs = (seg: string) =>
      (seg.match(/[^\s|;&<>()'"]+\.md\b/g) ?? []).some((tok) => {
        if (tok.startsWith("~") || tok.startsWith("$")) return false;
        const abs = isAbsolute(tok) ? resolve(tok) : absCwd ? resolve(absCwd, tok) : undefined;
        return abs !== undefined && within(abs, ws.root);
      });
    // per command segment: `sed -i … app.js; ls Tasks/x.md` edits no task file
    if (cmd.split(/;|&&|\|\||\|/).some((seg) => IN_PLACE.test(seg) && mdInWs(seg))) {
      return "don't edit task files in place from the shell — use the Edit tool (edits must be additive and keep the te: line).";
    }
    if (PUSH.test(cmd)) {
      return "never git push from a TeamEngage workspace — the human pushes.";
    }
  }
  return null;
}

/** PreToolUse decision: a deny reason, or null to allow. */
export function guardToolUse(input: ToolUse, wss: GuardWorkspace[], read: ReadFile): string | null {
  const t = input.tool_input ?? {};
  const absOf = (p: unknown) => {
    const s = String(p ?? "");
    if (!s) return undefined;
    return isAbsolute(s) ? resolve(s) : resolve(input.cwd ?? process.cwd(), s);
  };
  switch (input.tool_name) {
    case "Write": {
      const abs = absOf(t.file_path);
      return abs ? checkWrite(abs, () => String(t.content ?? ""), wss, read) : null;
    }
    case "Edit": {
      const abs = absOf(t.file_path);
      return abs ? checkWrite(abs, (b) => (b === null ? null : applyEdits(b, [t])), wss, read) : null;
    }
    case "MultiEdit": {
      const abs = absOf(t.file_path);
      const edits = Array.isArray(t.edits) ? (t.edits as Array<Record<string, unknown>>) : [];
      return abs ? checkWrite(abs, (b) => (b === null ? null : applyEdits(b, edits)), wss, read) : null;
    }
    case "NotebookEdit": {
      const abs = absOf(t.notebook_path);
      const ws = abs ? wsFor(abs, wss) : undefined;
      return ws && abs && within(abs, ws.plansDir) ? `${rel(ws, abs)}: ${PLANS_MSG}.` : null;
    }
    case "Bash":
      return checkBash(String(t.command ?? ""), input.cwd, wss);
    default:
      return null;
  }
}

/**
 * The port this environment's daemon answers on, when known: the bound port
 * recorded in `<home>/.teamengage/daemon.json`, else TE_PORT (what a fresh
 * daemon will bind). Read by hand so this module stays free of the daemon's
 * server imports — the hook runs on every tool call.
 */
export function recordedDaemonPort(home?: string): number | undefined {
  try {
    const info = JSON.parse(readFileSync(join(teHome(home), "daemon.json"), "utf8")) as {
      port?: unknown;
    };
    return typeof info.port === "number" && info.port > 0 ? info.port : undefined;
  } catch {
    return undefined;
  }
}

/** The /agent API line every SessionStart context carries. */
function agentApiLine(port: number): string {
  const agentApi = port
    ? `http://127.0.0.1:${port}/agent`
    : "the /agent API of this machine's teamengaged (the port lives in <home>/.teamengage/daemon.json)";
  return `Use the TeamEngage tools: ${agentApi} (curl) or the "teamengage" MCP server —`;
}

const daemonPort = (home?: string) =>
  recordedDaemonPort(home ?? process.env.TEAMENGAGE_HOME) ?? (Number(process.env.TE_PORT) || 0);

/**
 * SessionStart context: when the session's directory is inside a
 * workspace, or contains one (drone_engage/ holds Tasks/), the rules are
 * injected so the agent starts with them.
 */
export function sessionContext(cwd: string, wss: GuardWorkspace[], rules: string, home?: string): string | null {
  const abs = resolve(cwd);
  const hits = wss.filter((w) => within(abs, w.root) || within(w.root, abs));
  if (!hits.length) return null;
  const where = hits.map((w) => `${w.name} (${w.root}${w.overlay ? ", task folder" : ""})`).join(", ");
  const openers = hits.map((w) => openerLine(w.name, home)).filter((l): l is string => l !== null);
  return [
    `TeamEngage coordinates work here: ${where}.`,
    ...openers,
    `Before picking up, creating or editing any task, read the workspace's AGENTS.md and follow it.`,
    agentApiLine(daemonPort()),
    `hello → next → brief → claim → log/ask → submit. Never mark work done, never git push.`,
    `A guard hook enforces the file rules below and will refuse violating edits.`,
    "",
    rules.trim(),
  ].join("\n");
}

// ---- routed focus (TE-0792) ----------------------------------------------

/**
 * The one-line focus a routed chat gets:
 * `focus: <workspace> / <App>[, skill <name>]` — the App part drops when
 * the route names no App, the skill part when the App record carries none
 * (TE-0785). Null when the route is not confident.
 */
export function focusLine(result: RouteResult, skill?: string): string | null {
  if (result.workspace === null || !result.confident) return null;
  const app = result.apps[0];
  let line = `focus: ${result.workspace}`;
  if (app) {
    line += ` / ${app.id}`;
    if (skill) line += `, skill ${skill}`;
  }
  return line;
}

/** The persona skill an App record names (TE-0785), or undefined. */
function appSkillName(ws: LoadedWorkspace, appId: string): string | undefined {
  try {
    const raw = loadApps(ws.root).find((a) => a.id === appId)?.skill;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

const workspaceWhere = (t: RouteWorkspace): string => {
  const root = resolve(t.ws.root);
  return `${t.name} (${root}${t.ws.config.mode === "overlay" ? ", task folder" : ""})`;
};

/**
 * TE-0824: the generated opener skill a workspace answers to — one line
 * naming it and the load rule, or null when the workspace has none (or
 * the human holds it).
 */
function openerLine(workspace: string, home?: string): string | null {
  const opener = openerSkillFor(workspace, home);
  if (opener === undefined || opener.held) return null;
  return `Workspace ${workspace}: load the skill \`${opener.name}\` before other tool calls when a message names ${workspace} or asks for work in it — questions too.`;
}

/**
 * SessionStart context through the router (TE-0792): a confident route
 * prints the `focus:` line and the protocol text for that workspace
 * only; anything less prints the candidates and tells the agent to ask
 * the human which one before it starts. No candidates at all → null.
 */
export function sessionRouteContext(opts: {
  cwd: string;
  targets: RouteWorkspace[];
  rules: string;
  home?: string;
}): string | null {
  const home = opts.home ?? process.env.TEAMENGAGE_HOME;
  const abs = resolve(opts.cwd);
  const port = daemonPort(home);
  const rulesText = opts.rules.trim();

  const result = routeChat(opts.targets, { cwd: abs }, { home });
  const target =
    result.workspace === null
      ? undefined
      : opts.targets.find((t) => t.name === result.workspace);
  const app = result.confident ? result.apps[0] : undefined;
  const focus = focusLine(result, target && app ? appSkillName(target.ws, app.id) : undefined);
  if (focus && target) {
    const opener = openerLine(target.name, home);
    return [
      focus,
      `TeamEngage coordinates work here: ${workspaceWhere(target)}.`,
      ...(opener !== null ? [opener] : []),
      `Before picking up, creating or editing any task, read the workspace's AGENTS.md and follow it.`,
      agentApiLine(port),
      `hello → next → brief → claim → log/ask → submit. Never mark work done, never git push.`,
      `A guard hook enforces the file rules below and will refuse violating edits.`,
      "",
      rulesText,
    ].join("\n");
  }

  // not confident — scored candidates first, the cwd-overlap set as fallback
  const byName = new Map(opts.targets.map((t) => [t.name, t]));
  const names: string[] = [];
  const push = (name: string) => {
    if (!names.includes(name)) names.push(name);
  };
  if (result.workspace !== null) push(result.workspace);
  for (const a of result.alternatives) push(a.workspace);
  if (!names.length) {
    for (const t of opts.targets) {
      const root = resolve(t.ws.root);
      if (within(abs, root) || within(root, abs)) push(t.name);
    }
  }
  const candidates = names
    .map((n) => byName.get(n))
    .filter((t): t is RouteWorkspace => t !== undefined);
  if (!candidates.length) return null;
  // one possible workspace is no choice at all — the plain context stands
  if (candidates.length === 1) {
    const opener = openerLine(candidates[0].name, home);
    return [
      `TeamEngage coordinates work here: ${workspaceWhere(candidates[0])}.`,
      ...(opener !== null ? [opener] : []),
      `Before picking up, creating or editing any task, read the workspace's AGENTS.md and follow it.`,
      agentApiLine(port),
      `hello → next → brief → claim → log/ask → submit. Never mark work done, never git push.`,
      `A guard hook enforces the file rules below and will refuse violating edits.`,
      "",
      rulesText,
    ].join("\n");
  }
  const candidateOpeners = candidates
    .map((t) => ({ t, opener: openerSkillFor(t.name, home) }))
    .filter((c) => c.opener !== undefined && !c.opener!.held);
  return [
    "TeamEngage: this chat could belong to more than one workspace —",
    "candidates:",
    ...candidates.map((t) => `  ${workspaceWhere(t)}`),
    ...candidateOpeners.map(
      (c) => `  skill \`${c.opener!.name}\` — load it before other tool calls when a message names ${c.t.name} or asks for work in it — questions too.`,
    ),
    "ask the human which one before you start.",
    agentApiLine(port),
    `hello → next → brief → claim → log/ask → submit. Never mark work done, never git push.`,
    `A guard hook enforces the file rules below and will refuse violating edits.`,
    "",
    rulesText,
  ].join("\n");
}

/** What the hook remembers about one session's prompt routing. */
export interface PromptRouteMemory {
  /** UserPromptSubmit events seen this session */
  prompts: number;
  /** `workspace:app` keys already announced — a repeat prints nothing new */
  announced: string[];
}

/**
 * UserPromptSubmit routing (TE-0792): score the prompt text (with the
 * cwd) and return the `focus:` line when it confidently names an App the
 * session has not heard yet — the first prompt counts like any other.
 * `memory` is mutated: the caller persists it per session.
 */
export function promptRouteFocus(opts: {
  text: string;
  cwd: string;
  targets: RouteWorkspace[];
  home?: string;
  memory: PromptRouteMemory;
}): string | null {
  const home = opts.home ?? process.env.TEAMENGAGE_HOME;
  const result = routeChat(
    opts.targets,
    { text: opts.text, cwd: resolve(opts.cwd) },
    { home },
  );
  opts.memory.prompts += 1;
  if (result.workspace === null || !result.confident || !result.apps.length) return null;
  const app = result.apps[0];
  const key = `${result.workspace}:${app.id}`;
  if (opts.memory.announced.includes(key)) return null;
  opts.memory.announced.push(key);
  const target = opts.targets.find((t) => t.name === result.workspace);
  const skill = target ? appSkillName(target.ws, app.id) : undefined;
  return focusLine(result, skill);
}

// ---- human mail delivery (TE-0287 / T3) -----------------------------------

/**
 * The X-TE-Session token this hook belongs to: TE_SESSION in the env (the
 * dispatcher and `te run` set it when they spawn the agent), else the same
 * variable read from an ancestor process — a hook runner that scrubs env
 * still leaves the agent's own session token under /proc. No token means no
 * session, and mail is never fetched for anyone else.
 */
export function hookSessionToken(
  env: Record<string, string | undefined> = process.env,
  procRoot = "/proc",
  startPid = process.ppid,
): string | undefined {
  if (env.TE_SESSION) return env.TE_SESSION;
  let pid = startPid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    let envText: string;
    try {
      envText = readFileSync(join(procRoot, String(pid), "environ")).toString("latin1");
    } catch {
      return undefined;
    }
    const hit = envText.split("\0").find((p) => p.startsWith("TE_SESSION="));
    if (hit) return hit.slice("TE_SESSION=".length) || undefined;
    try {
      pid = Number(/^PPid:\s*(\d+)$/m.exec(readFileSync(join(procRoot, String(pid), "status"), "utf8"))?.[1] ?? 0);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The mail reply's lines, rewritten in T2's block form —
 * `MESSAGE FROM THE HUMAN (M-NN, <priority>): <text> — answer with ack M-NN {reply}`.
 * `no mail` and an empty reply give null; a line that does not parse passes
 * through verbatim rather than being dropped.
 */
export function mailBlockText(mailReply: string): string | null {
  const lines = mailReply
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length || lines[0] === "no mail") return null;
  const out = lines.map((line) => {
    const m = /^(M-\d+) \[(\w+)\] on \S+ — (.*) — answer with: ack \S+ \{reply\}$/.exec(line);
    if (!m) return line;
    const [, id, priority, body] = m;
    // the header already names the human; a relayed origin stays visible
    const text = body.replace(/^human: /, "");
    return `MESSAGE FROM THE HUMAN (${id}, ${priority}): ${text} — answer with ack ${id} {reply}`;
  });
  return out.join("\n");
}

/**
 * Mail for the PostToolUse / UserPromptSubmit hook: GET /agent/mail?via=hook
 * with this session's token, formatted as the context block the agent sees.
 * Fail-open like the guard: no token → no call at all; any error or the
 * timeout → null (the caller prints nothing and exits 0).
 */
export async function hookMailBlock(opts: {
  token?: string;
  port?: number;
  home?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  procRoot?: string;
}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const token = opts.token ?? hookSessionToken(env, opts.procRoot);
  if (!token) return null;
  const port =
    opts.port ?? recordedDaemonPort(opts.home ?? env.TEAMENGAGE_HOME) ?? (Number(env.TE_PORT) || 0);
  if (!port) return null;
  const f = opts.fetchImpl ?? fetch;
  try {
    const res = await f(`http://127.0.0.1:${port}/agent/mail?via=hook`, {
      headers: { "x-te-session": token },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 1000),
    });
    if (!res.ok) return null;
    return mailBlockText(await res.text());
  } catch {
    return null;
  }
}
