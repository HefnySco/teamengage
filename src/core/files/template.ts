import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { withTeTag } from "./source.js";
import { renderChecks } from "./markdown.js";
import type { Check } from "../model/index.js";
import { PACK } from "../model/item.js";
import { typeSpec, deliveryType, type Pack } from "../pack/load.js";
import { DISCUSSION_SECTIONS } from "../pack/schema.js";

/**
 * The task-file standard (docs/TASK-FORMAT.md). `propose` renders new task
 * files with it in overlay mode, `te agents-md` / the HTTP guide print the
 * authoring rules, and it is the target format for cleaning up older files.
 * The `**Depends on:**` line is the same one the importer parses.
 */

export interface TaskDraft {
  id: string;
  type: string;
  title: string;
  summary?: string;
  depends_on?: string[];
  parent?: string;
  /** loose references (e.g. the ideas a plan was generated from) — no ordering */
  relates?: string[];
  /** items where the problem was found — reference only */
  found_by?: string[];
  /** repos / paths the work touches, free text (`droneengage_mavlink: src/mission/**`) */
  touches?: string[];
  /** checkable acceptance criteria, one per line */
  acceptance?: string[];
  /** machine checks — `te verify` runs them in their repo (GL-0348) */
  checks?: Check[];
  /** body text for the node's ## sections, keyed by heading — the discuss
   *  kind's fixed set and the type's declared pack sections (TE-0422) */
  sections?: Record<string, string>;
  /** plain-English version for the human (STE) — a ## Simple section in the task file (TE-0178) */
  simple?: string;
}

/**
 * A discussion file's distilled layer — fixed sections in this order
 * (TE-0156), declared in the pack schema beside the other kernel section
 * names (TE-0422). `## Summary`, `## Artifacts` and `## Notes` join them
 * in renderTaskBody; the rest can be filled through TaskDraft.sections.
 */
export { DISCUSSION_SECTIONS };

/**
 * The pack's default work-order type — the first claimable type that is
 * neither a roll-up container nor a problem. Its display.kind is the
 * default UI kind bucket.
 */
const WORK_TYPE = PACK.types.find((t) => t.claimable && !t.container && !t.problem) ?? PACK.types[0];
const DEFAULT_KIND = WORK_TYPE?.display?.kind ?? "work";

/**
 * The UI kind bucket a type renders as — the pack's display.kind, the
 * work-order default when a type carries none (TE-0390 / gap 1).
 */
export function kindOf(type: string, pack: Pack = PACK): string {
  return typeSpec(pack, type)?.display?.kind ?? DEFAULT_KIND;
}

/** Body of a task file (without the `te:` frontmatter). */
export function renderTaskBody(d: TaskDraft, pack: Pack = PACK): string {
  const discussion = kindOf(d.type, pack) === "discuss";
  // source documents and the delivery record carry no
  // deps/touches/acceptance/checks — they are not work orders
  const tspec = typeSpec(pack, d.type);
  const record = tspec?.source === true || d.type === deliveryType(pack);
  const block: string[] = [];
  if (!record) {
    const deps = d.depends_on?.length ? d.depends_on.join(", ") : "nothing";
    block.push(`**Depends on:** ${deps}`);
    if (d.parent) block.push(`**Parent:** ${d.parent}`);
  }
  if (d.relates?.length) block.push(`**Relates:** ${d.relates.join(", ")}`);
  if (d.found_by?.length) block.push(`**Found by:** ${d.found_by.join(", ")}`);
  if (!record) block.push(`**Touches:** ${d.touches?.length ? d.touches.join("; ") : "TBD"}`);
  const acceptance = d.acceptance?.length
    ? d.acceptance.map((a) => `- [ ] ${a.replace(/^-\s*(\[[ x]\]\s*)?/i, "")}`)
    : ["- [ ] TBD — the human or the planner fills this in before approval"];
  const checks = d.checks?.length ? renderChecks(d.checks) : "";
  return [
    `# ${d.title}`,
    "",
    ...(block.length ? [...block, ""] : []),
    "## Summary",
    (d.summary ?? d.title).trim(),
    "",
    ...(d.simple?.trim() ? ["## Simple", d.simple.trim(), ""] : []),
    // the pack's declared node sections (TE-0422) — the type's own
    // template layer between the summary and the work-order tail
    ...(tspec?.sections ?? []).flatMap((h) => [`## ${h}`, (d.sections?.[h] ?? "").trim(), ""]),
    ...(discussion
      ? DISCUSSION_SECTIONS.flatMap((h) => [`## ${h}`, (d.sections?.[h] ?? "").trim(), ""])
      : []),
    // records are not work orders — no acceptance checklist, no checks
    ...(record ? [] : ["## Acceptance", ...acceptance, ""]),
    ...(record || !checks ? [] : ["## Checks", checks]),
    "## Artifacts",
    "",
    "## Notes",
    "",
    // the managed thought log (TE-0403) — think appends the weighed
    // options here; a record kind is never worked, so it carries none
    ...(record ? [] : ["## Thoughts", ""]),
  ].join("\n");
}

/** Full task file: `te:` frontmatter + body. */
export function renderTaskFile(d: TaskDraft, pack: Pack = PACK): string {
  return withTeTag(renderTaskBody(d, pack), d.id);
}

/** Plain-English companion (`X.simple.md`). */
export function renderSimpleFile(id: string, title: string, simple: string): string {
  return withTeTag(`# ${title} (simple)\n\n${simple.trim()}\n`, id);
}

/** `Mission re-run: reset seq!` → `mission-re-run-reset-seq` (≤ 48 chars, word-trimmed). */
export function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (s.length <= 48) return s || WORK_TYPE.id;
  const cut = s.slice(0, 48);
  // the cut ended exactly between two words → keep it; mid-word → drop the stub
  if (s[48] === "-") return cut;
  return cut.replace(/-[^-]*$/, "") || cut;
}

/** File prefix per UI kind — work-order kinds share TASK. */
const KIND_PREFIX: Record<string, "TASK" | "PHASE" | "IDEA" | "FE" | "DISC"> = {
  plan: "PHASE",
  idea: "IDEA",
  feature: "FE",
  discuss: "DISC",
};

/** `TASK` for work items, `PHASE` for plans, `IDEA`/`DISC`/`FE` for record kinds. */
export function filePrefix(type: string, pack: Pack = PACK): "TASK" | "PHASE" | "IDEA" | "FE" | "DISC" {
  return KIND_PREFIX[kindOf(type, pack)] ?? "TASK";
}

/**
 * Next free `<PREFIX>-NN` in a project folder: one above the highest number
 * used anywhere under it (done/ included, so numbers are never reused), two
 * digits minimum. `taken` adds numbers allocated earlier in the same batch.
 */
export function nextTaskNumber(dir: string, prefix: string, taken: Iterable<number> = []): number {
  const re = new RegExp(`^${prefix}-(\\d+)(?:[.-]|$)`, "i");
  let max = Math.max(0, ...taken);
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) walk(join(d, e.name));
      else {
        const m = re.exec(e.name);
        if (m) max = Math.max(max, Number(m[1]));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return max + 1;
}

/**
 * `TASK-NN-<slug>.md`. A title that carries its own number (`TASK-14 — Fix
 * x`, `PHASE-2: Y`) is slugged without it — the file gets the allocated one.
 */
export function taskFileName(prefix: string, n: number, title: string): string {
  const bare = title.replace(/^\s*(?:task|phase|idea|disc)[-\s]*[\d.]+[a-z]?\s*[—–:-]*\s*/i, "") || title;
  return `${prefix}-${String(n).padStart(2, "0")}-${slugify(bare)}.md`;
}

/**
 * How agents write text the human reads — and notes other agents work
 * from: ASD-STE100 Simplified Technical English. One definition, used by
 * `te agents-md`, GET /agent and `hello`; the write tools point at it.
 */
export const WRITING_RULES = `Write every text the human reads in ASD-STE100 Simplified Technical
English (STE) — and every note another agent works from:
- short sentences, one idea each, ~20 words max;
- active voice, present tense, one instruction per sentence;
- approved simple words only — one word, one meaning, used the same way
  everywhere ("show" not "indicate", "use" not "utilize");
- technical names stay as-is — functions, commands, file:line, field
  names; STE covers the prose around them.
Applies to: task titles, summaries, acceptance items, notes, the simple
version, questions, logs, walkthroughs, review text, handoffs.`;

/** Authoring rules for agent instruction files (`te agents-md`, GET /agent). */
export const AUTHORING_RULES = `Writing plans and tasks (overlay mode — the task folder is the plan)
- One task per file: <project>/TASK-<NN>-<slug>.md. Epics are PHASE-*.md or
  *-MEGAPLAN.md. The optional plain-English version for the human (in STE)
  is a ## Simple section in the task file.
- Ideas are IDEA-*.md — source documents (thoughts, specs, brainstorms) an
  agent can be asked to plan from. They are never claimed; tasks generated
  from one name it in \`relates\`.
- Discussions are DISC-*.md — saved chats: a distilled summary plus the
  raw transcript in DISC-*.transcript.md. They are sources like ideas —
  never claimed; tasks name them in \`relates\`. Save a chat with capture,
  read one with brief, and promote a guideline or decision line with
  promote — the human settles the result in the inbox.
- Every task file has: a "# Title", a "**Depends on:**" line (ids, or
  "nothing"), a "**Touches:**" line (repos/paths), and a "## Acceptance"
  checklist an agent can verify. Format: \`te template\`.
- A task waits only for tasks in its own workspace: depends_on names
  local ids only, never a ws:ID. Work in another workspace needs a
  mirror the human makes with \`te mirror\` — ask the human, never guess
  an id. relates, found_by and mirror_of may name a ws:ID.
- Create tasks with propose (it writes the file from the template and
  tracks it) — never by hand. Work generated from an idea names it in
  \`relates\` (reference only — no ordering, no gate). Plain-English version
  for the human, in STE: simple <id> {text} (writes the task file's
  ## Simple section) — never by hand.
- Every task carries at least one domain (#tag). Give domains in propose,
  or they are inferred from the title/touches/summary — a proposal where
  nothing applies is refused. A fix (type bug, or fix/bug/defect/
  regression words in title or summary) always gets #bug.
- Touches prefixes name an App: propose, edit and rescope resolve each
  'repo: path' prefix against the workspace's Apps — an unknown or
  ambiguous prefix is refused with the nearest App named, and a prefix
  that matches only by case is stored in the App key's own case. Empty or
  TBD Touches bring a warning, not a refusal — approval is the gate that
  refuses them — unless the entry is the human's
  'cross-cutting — <reason>' mark. A workspace with no apps pack skips
  the rule. An App's \`owner: <workspace>\` line makes it foreign when the
  owner is another workspace: a write whose Touches resolve only to
  foreign Apps is refused, and approval refuses it too — create the task
  in the owner workspace, or add the own App that the integration
  changes. Mentions stay free: relates, found_by and the apps field of
  ideas and discussions may name a foreign App.
- Never edit or remove the "te:" frontmatter line; never move files into
  done/ — status lives in TeamEngage, the human moves files.
- Notes worth keeping in a task: note <id> {text} (appends to its "## Notes").
  An option you weighed: think <id> {option, verdict, reason} — it lands
  in the managed "## Thoughts" section; never write there by hand.
  Other edits to existing task files: additive only (e.g. new "## Acceptance"
  items), each recorded with log.
- Scope is the human's. Never widen a task's "**Touches:**" or rewrite its
  acceptance — not while working, reviewing or taking over a fix. A commit
  that needs one or two files outside Touches declares them at submit
  (extra_touches + extra_touches_reason) — they show as 'outside scope'
  and the human judges them at acceptance. Work that needs more → propose
  a new task that depends on the original (its own Touches + acceptance);
  the human approves it and it is reviewed on its own.
  A task for a problem you found (a bug) names the item where you found it in
  found_by, not in depends_on. found_by is reference only: no ordering, no gate.
  Exceptions while a task is a draft: a planner may rewrite any of it with
  edit <id> {…fields, reason} (title, summary, acceptance, touches,
  depends_on, parent, tier, domains); rescope <id> still covers
  touches/add_acceptance. It stays a draft until the human approves again.
- A task that is stale, superseded, duplicated or wrong → flag_drop <id>
  {reason}. The human drops it or keeps it — agents never drop themselves.
`;

/**
 * TE-0354: the one short protocol text. `te agents-md` prints it and
 * GET /agent with no role returns it: where the daemon is, the one start
 * call, the five rules an agent must never break, and the pointer to the
 * rules topics that carry the detail. AGENTS_MD_LIMIT caps its length so
 * a pasted copy stays cheap in every session prompt.
 */
export const AGENTS_MD_LIMIT = 1400;

/** The line only the current short text carries — a file holding it is fresh. */
export const AGENTS_MD_CURRENT_MARK = "rules <topic> for the detail";

/** `base` is the daemon's http URL — the text names `${base}/agent`. */
export function agentsMdText(base: string): string {
  return `# TeamEngage agent protocol
This workspace is coordinated by TeamEngage. Read everything freely;
change state ONLY through it — never edit files under .teamengage/.

The daemon answers at ${base}/agent (plain HTTP, or the MCP server
"teamengage"). One call to start:

  curl -s -X POST ${base}/agent/start -d '{"agent":"<your-name>","item":"<task id>"}'

It registers you, claims the item and returns the token, the claim paths
and the brief — send the token as X-TE-Session on every later call.

The six rules you must never break:
1. Never edit .teamengage/ files or a task's te: line.
2. Never move files into done/ — status lives in TeamEngage.
3. Never git push — the human pushes, answers and accepts.
4. Never mark work done — submit hands it to the human.
5. Never widen a task's Touches or acceptance — ask, or propose instead.
6. Never put a ws:ID in depends_on — foreign work needs a mirror the
   human makes with te mirror; ask, never guess an id.

Follow the brief's rules: block; propose rules with POST ${base}/agent/remember — the human approves.

Call rules <topic> for the detail — rules, authoring, writing, session,
ops, mail, reviewing, examples, general, tiers, roles, autonomy, layers, memory. The full
text: curl ${base}/agent?role=coder
`;
}

/**
 * `te agents-md --global`: a three-line pointer for an IDE's global rule
 * file — it names the task folder and sends the agent to that folder's
 * AGENTS.md instead of embedding the protocol.
 */
export function agentsMdGlobalText(taskRoot: string): string {
  return `# TeamEngage
The task specs in ${taskRoot} are tracked by TeamEngage.
Before picking up, executing, creating or editing any task there, read ${taskRoot}/AGENTS.md and follow it.
`;
}

/**
 * TE-0354: how a rule file relates to the current agents-md text.
 * "full-copy" holds a section of the old long protocol, "stale" holds a
 * protocol block that matches neither, "current" carries the current
 * text's mark, "none" has no protocol content at all.
 */
export type AgentsMdStatus = "none" | "current" | "stale" | "full-copy";

/** Sentences only the old long text had — one hit marks a full copy. */
const AGENTS_MD_FULL_COPY_MARKS = [
  "Writing plans and tasks (overlay mode",
  "Reviewing (a second session, never the holder)",
  'A wrong "## Evidence" line is never rewritten',
  "Writing — ASD-STE100 Simplified Technical English",
];

/**
 * `expected` is the text `te agents-md` prints now — agentsMdText(base) for
 * this machine's daemon. When it is given, a protocol block counts as
 * current only when it matches that text exactly: a copy with a wrong port
 * or edited rules reports "stale". Without it the marks below decide.
 */
export function agentsMdStatus(content: string, expected?: string): AgentsMdStatus {
  if (!/teamengage/i.test(content)) return "none";
  if (AGENTS_MD_FULL_COPY_MARKS.some((m) => content.includes(m))) return "full-copy";
  const embedsProtocol =
    content.includes(AGENTS_MD_CURRENT_MARK) ||
    content.includes("TeamEngage agent protocol") ||
    /127\.0\.0\.1:\d+\/agent/.test(content) ||
    content.includes("X-TE-Session");
  if (!embedsProtocol) return "none";
  if (expected !== undefined) return content.includes(expected) ? "current" : "stale";
  return content.includes(AGENTS_MD_CURRENT_MARK) ? "current" : "stale";
}

/** What `te template` prints: the standard, as a filled-in example. */
export const TEMPLATE_EXAMPLE = `<!-- <project>/TASK-<NN>-<slug>.md — written by propose; the te: line is added for you -->
${renderTaskBody({
  id: "XX-0000",
  type: WORK_TYPE?.id ?? "",
  title: "TASK-14 — Clear latched events when a mission restarts",
  depends_on: ["GL-0019"],
  parent: "GL-0003",
  touches: ["droneengage_mavlink: src/mission/**", "droneengage_comm: src/de_mission/**"],
  summary:
    "When TASK-13 detects a mission restart, latched module events from the previous\n" +
    "run must be cleared so the second run fires them again.",
  acceptance: [
    "a second AUTO run of the same mission fires every module event again (SITL: tests/rerun.sh)",
    "jumping back to an earlier waypoint re-fires the events from that waypoint on",
    "unit test for the restart handler passes: ctest -R mission_restart",
  ],
})}`;
