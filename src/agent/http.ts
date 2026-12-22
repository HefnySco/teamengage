import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z, type ZodTypeAny } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DaemonCtx, WorkspaceRuntime } from "../daemon/server/context.js";
import type { Session } from "../core/model/session.js";
import {
  pendingMailBlock,
  withMailBlock,
  TOOL_ALIASES,
  withAliasNote,
  pickWorkspace,
  applySessionFocus,
  type AgentBinding,
} from "../mcp/server/mcp.js";
import { registerReadTools } from "../mcp/tools/read.js";
import { registerWriteTools } from "../mcp/tools/write.js";
import { registerOpsTools } from "./ops-tools.js";
import { WorkspaceOps } from "../daemon/api/ops.js";
import { AUTHORING_RULES, WRITING_RULES, agentsMdText, slugify } from "../core/files/template.js";
import { emitFrontmatter, parseDocFile } from "../core/files/markdown.js";
import { initialStatusOf, taskFolderOf } from "../core/pack/index.js";
import { PACK } from "../core/model/item.js";
import { errFrom, errText, okText, type ToolResult } from "../mcp/format.js";
import { writeResultRecord, type ResultWriteHost } from "../core/verify/results.js";
import { appDiff, appMatrix } from "../daemon/api/opsapi.js";
import { routeChat } from "../core/route/route.js";
import { memoryListLines, rulesListLines, type MemoryIdentity } from "../core/index/context.js";
import {
  loadOpenerAuthor,
  openerAppSignature,
  recordOpenerMiss,
  submitOpenerText,
} from "../core/skills/author.js";
import { openerAppFacts, openerSkillFor, syncGeneratedOpener } from "../core/skills/generated.js";

/**
 * Plain-HTTP agent interface (DESIGN §7): any local AI that can run `curl`
 * drives TeamEngage with no MCP setup. `GET /agent` describes the protocol;
 * every MCP tool is reachable as `/agent/<tool>[/<id>]` with the SAME handler
 * (collected from registerRead/WriteTools), so output and rules are identical.
 *
 * Auth: no daemon token. Instead the daemon is loopback-only and these routes
 * refuse browsers — a non-loopback Host (DNS rebinding) or any Origin header
 * (cross-site requests) is rejected. Local processes are trusted, as with the
 * plans files themselves. `POST /agent/hello` mints a session token that the
 * agent sends as `X-TE-Session` on every later call.
 */

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> | ToolResult;

interface Tool {
  description: string;
  shape: Record<string, ZodTypeAny>;
  handler: Handler;
}

/** Captures `registerTool` calls so the MCP handlers can be called over HTTP. */
function collectTools(binding: AgentBinding, ctx: DaemonCtx): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const collector = {
    registerTool(
      name: string,
      meta: { description?: string; inputSchema?: Record<string, ZodTypeAny> },
      handler: Handler,
    ) {
      tools.set(name, {
        description: meta.description ?? "",
        shape: meta.inputSchema ?? {},
        handler,
      });
    },
  } as unknown as McpServer;
  registerReadTools(collector, binding, ctx);
  registerWriteTools(collector, binding, ctx);
  registerOpsTools(collector, binding, ctx);
  // TE-0352: over HTTP the old names are aliases too — the reply names the
  // replacing call the same way the MCP hidden alias does
  for (const [name, t] of tools) {
    if (TOOL_ALIASES[name]) t.handler = withAliasNote(name, t.handler);
  }
  return tools;
}

interface HttpSession {
  binding: AgentBinding;
  tools: Map<string, Tool>;
}

/** The standing of a general rule document (TE-0431) — the pack owns the words. */
export type GeneralRuleState = string;

/** One parsed rules/*.rule.md document. */
export interface GeneralRule {
  id: string;
  title: string;
  text: string;
  state: GeneralRuleState;
  applies: string[];
  path: string;
}

export const GENERAL_RULES_START = "<!-- teamengage:general-rules:start -->";
export const GENERAL_RULES_END = "<!-- teamengage:general-rules:end -->";

/** The pack type whose files are the general-rule documents. */
function generalRuleType() {
  const t = PACK.types.find((ty) => ty.files?.endsWith(".rule.md"));
  if (!t) throw new Error("the loaded pack declares no general-rule document type");
  return t;
}

/**
 * The state words in pack order: proposed first, active second, superseded
 * third. The kernel reads the positions; the pack owns the spellings.
 */
function generalRuleStates(): { proposed: string; active: string; superseded?: string } {
  const values = PACK.fields.state?.values ?? [];
  if (values.length < 2) throw new Error("the general-rule state field needs at least two values");
  return { proposed: values[0], active: values[1], superseded: values[2] };
}

/** The literal directory part of the document type's files glob. */
function generalRuleDir(taskRoot: string): string {
  const files = generalRuleType().files ?? "";
  const lit = files.slice(0, files.search(/[*?]/) === -1 ? files.length : files.search(/[*?]/));
  const cut = lit.lastIndexOf("/");
  return join(taskRoot, cut === -1 ? "." : lit.slice(0, cut));
}

/** The document file suffix the type's glob declares. */
function generalRuleSuffix(): string {
  return basename(generalRuleType().files ?? "").replace(/^[*?]+/, "");
}

/** The instruction text under an optional leading `# title` line. */
function generalRuleText(body: string, title: string): string {
  let text = body.trim();
  const first = /^#\s+(.+?)\s*(?:\r?\n|$)/.exec(text);
  if (first && first[1].trim().toLowerCase() === title.trim().toLowerCase()) {
    text = text.slice(first[0].length).trim();
  }
  return text;
}

/** Normalize the applies list — case is input noise, never a refusal. */
export function normalizeRuleApplies(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out = [...new Set(raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  return out.length ? out : ["all"];
}

/**
 * Read every rules/*.rule.md document in a task folder (TE-0431). A bad
 * file is skipped here — the index already reports it as a document-node
 * finding; generation must not write half a rule into the IDE files.
 */
export function loadGeneralRules(taskRoot: string): GeneralRule[] {
  const dir = generalRuleDir(taskRoot);
  if (!existsSync(dir)) return [];
  const out: GeneralRule[] = [];
  const suffix = generalRuleSuffix();
  const states = generalRuleStates();
  for (const name of readdirSync(dir).filter((n) => n.endsWith(suffix)).sort()) {
    const path = join(dir, name);
    try {
      const doc = parseDocFile(readFileSync(path, "utf8"), path);
      const meta = doc.meta as Record<string, unknown>;
      const title = typeof meta.title === "string" ? meta.title.trim() : "";
      if (!title) continue;
      const stateRaw = typeof meta.state === "string" ? meta.state.trim().toLowerCase() : states.proposed;
      const state: GeneralRuleState =
        stateRaw === states.active || stateRaw === states.superseded ? stateRaw : states.proposed;
      out.push({
        id:
          typeof meta.id === "string" && meta.id.trim()
            ? meta.id.trim().toLowerCase()
            : basename(name, suffix),
        title,
        text: generalRuleText(doc.raw.body, title),
        state,
        applies: normalizeRuleApplies(meta.applies),
        path,
      });
    } catch {
      /* invalid rule documents stay index findings */
    }
  }
  return out;
}

/** Active rules that apply to one IDE kind (or a file shared by several kinds). */
export function generalRulesForKind(rules: GeneralRule[], kind: string | string[]): GeneralRule[] {
  const kinds = new Set((Array.isArray(kind) ? kind : [kind]).map((k) => k.toLowerCase()));
  const byId = new Map<string, GeneralRule>();
  for (const rule of rules) if (!byId.has(rule.id)) byId.set(rule.id, rule);
  return [...byId.values()].filter(
    (rule) =>
      rule.state === generalRuleStates().active &&
      (rule.applies.includes("all") || rule.applies.some((a) => kinds.has(a))),
  );
}

/** The canonical marked block written into an IDE global rule file. */
export function renderGeneralRulesBlock(rules: GeneralRule[]): string {
  if (!rules.length) return "";
  const lines = [GENERAL_RULES_START, "", "## TeamEngage general rules"];
  for (const rule of rules) {
    lines.push("", `### ${rule.title}`, "");
    lines.push(...(rule.text || "(no instruction text)").split(/\r?\n/));
  }
  lines.push("", GENERAL_RULES_END);
  return lines.join("\n");
}

/** The marked block inside `content`, without the newline after the end marker. */
export function generalRulesBlockText(content: string): string | undefined {
  const start = content.indexOf(GENERAL_RULES_START);
  if (start < 0) return undefined;
  const end = content.indexOf(GENERAL_RULES_END, start);
  return end < 0 ? content.slice(start) : content.slice(start, end + GENERAL_RULES_END.length);
}

/**
 * Replace or append the marked block. Text outside the block is byte-for-byte
 * kept; an unchanged block means the caller need not write the file at all.
 */
export function upsertGeneralRulesBlock(content: string, block: string): string {
  const start = content.indexOf(GENERAL_RULES_START);
  if (start >= 0) {
    const endAt = content.indexOf(GENERAL_RULES_END, start);
    const end = endAt < 0 ? content.length : endAt + GENERAL_RULES_END.length;
    if (!block) return content.slice(0, start) + content.slice(end);
    return content.slice(0, start) + block + content.slice(end);
  }
  if (!block) return content;
  if (!content) return `${block}\n`;
  let out = content.endsWith("\n") ? content : `${content}\n`;
  if (!out.endsWith("\n\n")) out += "\n";
  return `${out}${block}\n`;
}

/** The `rules general` topic — active rule titles and their full instruction texts. */
export function generalRulesTopic(rules: GeneralRule[]): string {
  const active = rules.filter((r) => r.state === generalRuleStates().active);
  if (!active.length) return "GENERAL RULES\nno active general rules";
  return `GENERAL RULES\n\n${active
    .map((r) => `## ${r.title}\n${r.text || "(no instruction text)"}`)
    .join("\n\n")}`;
}

/** Write one proposed rule document; activation stays a human file edit. */
async function proposeGeneralRule(
  wsr: WorkspaceRuntime,
  session: Session,
  input: { title: string; text: string; applies: string[] },
): Promise<{ id: string; file: string }> {
  const taskRoot = taskFolderOf(wsr.ws.plansDir);
  const dir = generalRuleDir(taskRoot);
  const suffix = generalRuleSuffix();
  const states = generalRuleStates();
  const base = slugify(input.title) || generalRuleType().id;
  let id = base;
  for (let n = 2; existsSync(join(dir, `${id}${suffix}`)); n += 1) id = `${base}-${n}`;
  const now = new Date().toISOString();
  const meta = {
    id,
    title: input.title,
    status: initialStatusOf(PACK, generalRuleType().id),
    state: states.proposed,
    applies: input.applies,
    version: 1,
    created: now,
    updated: now,
  };
  mkdirSync(dir, { recursive: true });
  const abs = join(dir, `${id}${suffix}`);
  const text = `${emitFrontmatter(meta)}# ${input.title}\n\n${input.text}\n`;
  await wsr.store.enqueue(async () => {
    writeFileSync(abs, text);
    await wsr.store.logEvent({
      ts: now,
      actor: session.id,
      session: session.id,
      item: id,
      action: "rule_propose",
      note: `proposed general rule ${id}`,
    });
    await wsr.store.idx.upsertFile(abs);
  });
  return { id, file: join("rules", `${id}${suffix}`) };
}

export const SESSION_HEADER = "x-te-session";

/** TE-0431: POST /agent/general-rule — a general-rule proposal. */
const RulePost = z.object({
  title: z.string().min(1),
  text: z.string().min(1),
  applies: z.union([z.string(), z.array(z.string())]).optional(),
  state: z.string().optional(),
  ws: z.string().optional(),
});

/** TE-0362: POST /agent/advise/<id> — a stored recommendation for the human. */
const AdvisePost = z.object({
  id: z.string().min(1),
  action: z.string().min(1),
  plain: z.string().min(1),
  reason: z.string().min(1),
  risk: z.enum(["low", "medium", "high"]),
  option: z.string().min(1).optional(),
  ws: z.string().optional(),
});

/** TE-0444: GET/POST /agent/apps/<app> — the stored matrix or a two-machine diff, as JSON. */
const AppsRead = z.object({
  mode: z.enum(["matrix", "diff"]).optional(),
  a: z.string().optional(),
  b: z.string().optional(),
  ws: z.string().optional(),
});

/** TE-0443: POST /agent/result/<app> — one app verdict on a machine and build. */
const ResultPost = z.object({
  machine: z.string().min(1),
  artifact_hash: z.string().min(1),
  verdict: z.enum(["works", "fails"]),
  proof: z.string().optional(),
  item: z.string().optional(),
  ws: z.string().optional(),
});

/** TE-0607 / RL3: POST /agent/remember — propose a memory record of any kind. */
const RememberPost = z.object({
  text: z.string().min(1),
  kind: z.string().optional(),
  domain: z.string().optional(),
  see: z.string().optional(),
  scope: z.unknown().optional(),
  supersedes: z.string().optional(),
  ws: z.string().optional(),
});

/** TE-0791: POST /agent/route — a chat text or cwd to a workspace and its Apps. */
const RoutePost = z.object({
  text: z.string().optional(),
  cwd: z.string().optional(),
});

/** TE-0793: POST /agent/focus — pin the session's workspace+Apps focus. */
const FocusPost = z.object({
  // TE-0795: workspace optional so {clear:true} can remove an unlocked focus
  workspace: z.string().min(1).optional(),
  apps: z.array(z.string()).optional(),
  locked: z.boolean().optional(),
  clear: z.boolean().optional(),
});

/** TE-0698: GET/POST /agent/focus_digest/<id> — input for the slicer, then its digest back. */
const FocusDigestPost = z.object({
  digest: z
    .object({
      summary: z.string().min(1),
      state: z.string().optional(),
      persons: z.array(z.object({ person: z.string(), line: z.string() })).optional(),
      asks: z
        .array(
          z.object({
            title: z.string(),
            direction: z.enum(["i_owe", "they_owe"]),
            person: z.string(),
            due: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  ws: z.string().optional(),
});

/** The rule proposal call — HTTP only, like advise. */
async function ruleCall(
  binding: AgentBinding,
  ctx: DaemonCtx,
  a: z.infer<typeof RulePost>,
): Promise<ToolResult> {
  if (!binding.session) return errText("NO_SESSION", "call hello first");
  const state = a.state?.trim().toLowerCase();
  if (state !== undefined && state !== "" && state !== generalRuleStates().proposed) {
    return errText("FORBIDDEN", "agents propose rules only in state proposed — the human activates them");
  }
  const wsr = pickWorkspace(binding, ctx, a.ws);
  if ("content" in wsr) return wsr;
  const title = a.title.trim().replace(/\s+/g, " ");
  const text = a.text.trim();
  if (!title || !text) return errText("USAGE", "rule needs non-empty title and text");
  try {
    const r = await proposeGeneralRule(wsr, binding.session, {
      title,
      text,
      applies: normalizeRuleApplies(a.applies),
    });
    return okText(`rule ${r.id} proposed in ${r.file} — the human activates it`);
  } catch (e) {
    return errFrom(e);
  }
}

/** The advise call's session/workspace resolution and its reply — same shape a tool gives. */
async function adviseCall(
  binding: AgentBinding,
  ctx: DaemonCtx,
  a: z.infer<typeof AdvisePost>,
): Promise<ToolResult> {
  if (!binding.session) return errText("NO_SESSION", "call hello first");
  const wsr = pickWorkspace(binding, ctx, a.ws, a.id);
  if ("content" in wsr) return wsr;
  try {
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const id = a.id.toUpperCase();
    const r = await ops.advise(binding.session, id, a);
    const warns = r.warnings.length ? `\n${r.warnings.map((w) => `warn: ${w}`).join("\n")}` : "";
    // the record's canonical item — `lesson:<n>` stays lowercase
    return okText(`advised ${r.advice.item}: ${r.advice.action}${warns}`);
  } catch (e) {
    return errFrom(e);
  }
}

/**
 * The result call's session/workspace resolution and write (TE-0443). HTTP
 * only — the MCP tools/list budget stays small, and the proof rule lives in
 * writeResultRecord either way. `item` defaults to the verify item named in
 * proof, then to the session's one live claim.
 */
async function resultCall(
  binding: AgentBinding,
  ctx: DaemonCtx,
  appRef: string,
  a: z.infer<typeof ResultPost>,
): Promise<ToolResult> {
  if (!binding.session) return errText("NO_SESSION", "call hello first");
  let source = a.item?.trim();
  if (!source && a.proof?.trim().toLowerCase().startsWith("verify:")) {
    source = a.proof.trim().slice("verify:".length);
  }
  const wsr = pickWorkspace(binding, ctx, a.ws, source);
  if ("content" in wsr) return wsr;
  try {
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    if (!source) {
      const held = [...ops.index.claims.values()].filter(
        (c) => c.holder === binding.session!.id && !c.conflicted,
      );
      if (held.length === 1) source = held[0].item;
    }
    const host: ResultWriteHost = {
      plansDir: wsr.ws.plansDir,
      machine: wsr.store.machine,
      enqueue: (job) => wsr.store.enqueue(job),
      logEvent: (e) => wsr.store.logEvent(e),
      commitPlanFiles: (paths, message) => wsr.store.commitPlanFiles(paths, message),
    };
    const r = await writeResultRecord(host, ops.index, {
      app: appRef,
      machine: a.machine,
      artifact_hash: a.artifact_hash,
      verdict: a.verdict,
      proof: a.proof,
      item: source ?? "",
      actor: { session: binding.session.id, machine: binding.session.machine },
    });
    return okText(
      `result ${appRef} ${a.verdict} on ${a.machine} — build ${a.artifact_hash}\n` +
        `proof ${r.record.fields.proof} — source ${r.record.basis.ref}\n` +
        `last good build on ${a.machine}: ${r.last_good ?? "none"}`,
    );
  } catch (e) {
    return errFrom(e);
  }
}

/**
 * TE-0607 / RL3: the remember call — an agent proposes a lesson,
 * preference, fact or rule. No claim is needed; the proposal waits in
 * the pending queue and is never live before the human approves.
 */
async function rememberCall(
  binding: AgentBinding,
  ctx: DaemonCtx,
  a: z.infer<typeof RememberPost>,
): Promise<ToolResult> {
  if (!binding.session) return errText("NO_SESSION", "call hello first");
  const wsr = pickWorkspace(binding, ctx, a.ws);
  if ("content" in wsr) return wsr;
  try {
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const r = await ops.remember(binding.session, {
      text: a.text,
      ...(a.kind !== undefined ? { kind: a.kind } : {}),
      ...(a.domain !== undefined ? { domain: a.domain } : {}),
      ...(a.see !== undefined ? { see: a.see } : {}),
      ...(a.scope !== undefined ? { scope: a.scope as never } : {}),
      ...(a.supersedes !== undefined ? { supersedes: a.supersedes } : {}),
    });
    // TE-0774: a near-duplicate merges into the matched record — the
    // reply names it instead of queueing a new candidate
    // TE-0786: the reply names the Apps the proposal bound by default
    const bound = "apps" in r && r.apps?.length ? ` (apps: ${r.apps.join(", ")})` : "";
    return okText(
      "merged" in r
        ? `remember: near-duplicate of ${r.merged} — merged, no new candidate waits`
        : `remembered ${r.kind} candidate #${r.pending} for #${r.domain} — it waits for the human's approval${bound}`,
    );
  } catch (e) {
    return errFrom(e);
  }
}

/**
 * TE-0698: the focus-digest call — one call, two steps. With no `digest`
 * it returns the slicer's input (participants, transcript, the workspace's
 * model setting); with `digest` it writes the model's slice. HTTP only —
 * the MCP tools/list budget does not pay for a call one skill drives.
 */
async function focusDigestCall(
  binding: AgentBinding,
  ctx: DaemonCtx,
  id: string,
  a: z.infer<typeof FocusDigestPost>,
): Promise<ToolResult> {
  if (!binding.session) return errText("NO_SESSION", "call hello first");
  const wsr = pickWorkspace(binding, ctx, a.ws, id);
  if ("content" in wsr) return wsr;
  try {
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    if (a.digest === undefined) {
      return okText(JSON.stringify(ops.focusDigestInput(id), null, 2));
    }
    const r = await ops.focusDigest(binding.session, id, a.digest);
    if (r.skipped) return okText(`skipped ${r.id} — already digested`);
    return okText(
      `digested ${r.id}\n` +
        (r.timeline?.length
          ? `timeline → ${r.timeline.map((t) => `${t.person} (${t.id})`).join(", ")}\n`
          : "") +
        (r.asks?.length
          ? `asks → ${r.asks.map((k) => `${k.id} '${k.title}'`).join(", ")}`
          : ""),
    );
  } catch (e) {
    return errFrom(e);
  }
}

/** The apps read call — HTTP only, so the MCP tools/list budget stays unchanged. */
async function appsCall(
  binding: AgentBinding,
  ctx: DaemonCtx,
  appRef: string,
  a: z.infer<typeof AppsRead>,
): Promise<ToolResult> {
  if (!binding.session) return errText("NO_SESSION", "call hello first");
  const wsr = pickWorkspace(binding, ctx, a.ws);
  if ("content" in wsr) return wsr;
  try {
    const mode = a.mode ?? "matrix";
    if (mode === "diff") {
      if (!a.a || !a.b) return errText("USAGE", "apps diff needs a and b");
      return okText(JSON.stringify(await appDiff(wsr, ctx, appRef, a.a, a.b), null, 2));
    }
    return okText(JSON.stringify(await appMatrix(wsr, ctx, appRef), null, 2));
  } catch (e) {
    return errFrom(e);
  }
}

/**
 * TE-0219: filled by registerAgentRoutes so `te discover` can rebind an
 * orphan's recovered TE_SESSION token to the session it re-mints — the
 * token map itself lives in the route registrar's closure.
 */
export const agentTokens: {
  rebind?: (token: string, session: Session, wsr: WorkspaceRuntime) => void;
} = {};

const STATUS: Record<string, number> = {
  NO_SESSION: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  AMBIGUOUS: 409,
  CLAIM_REFUSED: 409,
  INVALID_TRANSITION: 409,
  OPS_ORDER: 409,
  OPS_PLAYBOOK_CHANGED: 409,
  OPS_TARGET_BUSY: 409,
  OPS_STATE: 409,
  OPS_NOT_OPTIONAL: 400,
  USAGE: 400,
  VALIDATION: 400,
  INVALID: 400,
};

/** `ERROR CODE: msg` → HTTP status; plain text otherwise → 200. The code
 * line need not be first — start puts the session line above the refusal. */
function statusOf(r: ToolResult): number {
  if (!r.isError) return 200;
  let code = "";
  for (const c of r.content) {
    const m = /^ERROR ([A-Z_]+):/m.exec(c.text ?? "");
    if (m) {
      code = m[1];
      break;
    }
  }
  return STATUS[code] ?? (code === "INTERNAL" ? 500 : 400);
}

/** Query strings are text; coerce what the tool schemas expect as numbers/bools/arrays. */
function coerce(v: unknown): unknown {
  if (typeof v !== "string") return v;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v === "true" || v === "false") return v === "true";
  if (v.startsWith("[") || v.startsWith("{")) {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function describeArgs(shape: Record<string, ZodTypeAny>): string {
  const parts = Object.entries(shape).map(([k, s]) => (s.isOptional() ? `${k}?` : k));
  return parts.length ? parts.join(", ") : "—";
}

/** Indent each non-empty line two spaces — the guide's AUTHORING/WRITING bodies. */
const guideIndent = (s: string): string =>
  s
    .split("\n")
    .map((l) => (l ? `  ${l}` : l))
    .join("\n");

/** The named sections of the GET /agent protocol text. */
export const AGENT_GUIDE_TOPICS = [
  "rules",
  "authoring",
  "writing",
  "session",
  "ops",
  "mail",
  "reviewing",
  "examples",
] as const;
export type AgentGuideTopic = (typeof AGENT_GUIDE_TOPICS)[number];

/**
 * TE-0319: one source for the long protocol text — agentGuide composes these
 * sections into GET /agent, and the MCP `rules` tool serves one by topic, so
 * no copy can drift. `base` is the daemon URL the curl examples embed.
 */
export function agentGuideSections(base: string): Record<AgentGuideTopic, string> {
  return {
    rules: `RULES
  1. Read freely: GET endpoints, or the plan files themselves.
  2. Change state ONLY through these endpoints — never edit .teamengage/ files.
  3. claim before touching code; work only in the paths brief/claim return.
  4. ask instead of guessing; submit with evidence: summary is required —
     the human's one short line under ## For the human (plain words, no
     code names); what+how+notes are accepted for one release and fold
     into it. tests auto-fills from te verify results; walkthrough is
     required on heavy-tier tasks only.
     A commit that needs one or two files outside the task's Touches
     declares them at submit: extra_touches (repo:path strings, at most
     2) + extra_touches_reason — they land as 'outside scope' Evidence
     lines the reviewer judges; a path locked by another live claim is
     refused. More than that stays the old rule: ask, or propose a
     dependent task.
     A field over its word limit is accepted — the reply carries a warn:
     line; a missing required field still fails.
     A retried task (an issues verdict or a handoff behind it) answers
     the harvest question at submit: lesson {text, domain?, apps?, machines?} — 'none' is
     a legal answer; the rest becomes a pending lesson for the human.
     Never mark work done. You may NOT set ready/done and must never git
     push — the human decides. The human approves, answers, and accepts.
     Ask, don't guess.
  5. A session that is NOT the holder may review submissions (query
     status=in_review): review records your verdict — ok is advisory for
     the human, issues sends broken work back. Never review your own
     submission. A review needs a summary — in STE, for the human: what
     you verified and why the verdict (max 25 words on a plain ok) — and
     findings carries the fix detail as a numbered list ({text, where,
     severity must|should}). note and report are accepted for one release
     and render inside the findings list.
     Anything the human must decide on — needs_human, issues — also needs
     ask_human: {problem (max 40 words), recommendation (max 30 words),
     options (2–3 labels, max 4 words each)} — the human's decision card.
     An issues verdict also answers the harvest question — lesson
     {text, domain?, apps?, machines?}; 'none' is legal.
     "ok, but the human should decide" → set
     needs_human so the accept is never automatic. The holder pulls its
     own submission back to keep working with withdraw.
  6. An in_review item with an "issues" verdict can be claimed by any
     session on the claim's machine — the claim and worktree move to you,
     so fix and submit again. The same takeover applies to an in_progress
     item whose holder's session ended (a dead claim): claim it and the
     worktree and branch become yours — continue, don't restart. A holder
     with no pid (a curl hello) counts as dead once it goes quiet past
     session_idle_after (default 2h) — claim the item then; before that
     limit, the holder may still be live: ask the human.
     Cross-machine takeover is refused. An "issues" verdict on a submission
     whose local holder is dead releases the claim to ready instead — a
     fix must never wait on a session that can't answer. A holder on
     another machine keeps its claim; the item stays in_review for that
     machine to pick up.
  7. Optional: declare a model tier at hello — light (Haiku-class), standard
     (Sonnet-class) or heavy (Opus-class) — and items above it are hidden
     from next and refused on claim. You may also declare a role at hello —
     planner, coder, reviewer or ops — and next picks its pool for it:
     a reviewer gets in_review items it did not submit, a planner gets
     ready sources nothing references yet and light-authored drafts to vet, a coder gets ready
     items. When stuck — same error twice, no new
     progress — STOP and call handoff (problem, tried, state, next): the
     claim is released and a fresh session continues from your note. Issues
     verdicts and handoffs count as attempts; the tier goes up after escalate_after
     of them, and at max_attempts the item waits for the human.
  8. A wrong record is never rewritten — supersede <id> {line, correct,
     reason, stream?} appends a correction naming the old text; it stays
     visible, marked superseded. stream defaults to evidence; a decision
     takes its D-NNNN, a lesson the #domain.
     Two decisions that oppose each other: conflict {a, b} marks the pair
     (each one's conflicts_with names the other) — te validate flags it
     until a supersede of either side clears it. Any session may mark, no
     claim — the spotter is rarely the holder.
     Lessons that helped: submit's lessons_used (['#dom:n'] or the lesson
     text) moves each one's confirm date — stale lessons drop out of
     brief and surface in te validate.
     Propose a lesson, preference, fact or rule with POST /agent/remember
     {text, kind?, domain?, scope?, see?, supersedes?} — no claim needed;
     it waits in the pending queue and is never live before the human
     approves. supersedes names a #domain:n record it becomes the next
     version of. A text equal to a live or pending record is refused
     with that record's id.`,
    authoring: `AUTHORING\n${guideIndent(AUTHORING_RULES)}`,
    writing: `WRITING\n${guideIndent(WRITING_RULES)}`,
    session: `SESSION
  This workspace is coordinated by TeamEngage (tracking state lives in
  .teamengage/). Read everything freely, but change state ONLY through
  TeamEngage — never edit files under .teamengage/.
  Plain HTTP (any agent with a shell): curl ${base}/agent prints the full
  protocol with copy-paste curl examples. Or use the MCP server
  "teamengage" if your IDE has it configured — same tools, same rules.
  curl -s -X POST ${base}/agent/hello -d '{"agent":"<your-name>"}'
    → first line: "token <TOKEN>"; send it on every later call:
  -H "X-TE-Session: <TOKEN>"
  Keep the token for the whole task. After a daemon restart, call hello again
  with "label":"<task id>": only that task's claim is rebound to your new
  session. Your other dead claims show as "resumable: …" — claim one only if
  it is yours to continue (the claim takes it over).
  The long form, when start is not the entry point:
  1. hello {agent: "<your-name>"}             — once per session (keep the token)
  2. next                                      — pick from the returned ids
  3. brief <id>                                — read targets, deps, decisions
  4. claim <id>                                — then work only in returned paths
  5. log <id> {note} / ask <id> {question}     — progress / blockers
  6. submit <id> {commits, summary, tests?, walkthrough?, provides?} — hand
     to the human (summary: one STE line; tests auto-fills from te verify;
     walkthrough required on heavy tasks; what+how+notes fold into summary
     for one release)
  You may NOT set ready/done and must never git push — the human decides.
  A retried task also answers the harvest question — lesson
  {text, domain?, apps?, machines?}; 'none' is legal.
  Ask, don't guess.
  An option you weighed: think <id> {option, verdict, reason} — a record in
  the managed ## Thoughts section, no claim needed.
  A finished item's short memory: harvest <id> {answer} records the prune
  harvest answer first — 'none' is legal; the digest call refuses an item
  without one. Then digest <id> {outcome, decisions, files, traps, proof} —
  done items only, the writer model must differ from the submitter's, and a
  second digest supersedes the first.`,
    ops: `OPS — playbooks and jobs (repeatable deploys; the daemon never runs the commands)
  A job runs the steps of a playbook in order. A cursor points at the
  current step. Only the step at the cursor takes a start, a result or a
  skip — anything else is refused with OPS_ORDER. A result while the
  playbook file changed is refused with OPS_PLAYBOOK_CHANGED. Only an
  optional step skips, and a reason is required. gate steps are human-only.
  One live job per target across machines — a second start is OPS_TARGET_BUSY.
  te ops exec runs each step in bash and posts the result with ops_step.
  ops_approve is human-only: an agent session gets FORBIDDEN.
  Read 'te machines show <id>' before you act on a machine — its rules come first.
  A task "Apply note to machine/playbook ..." turns a human note into YAML —
  follow the te-ops skill, section 7 "Apply a machine or playbook note".`,
    mail: `MAIL — the human's messages to you (TE-0285, TE-0286)
  Mail — the human can send you a message on an item you hold. The human
  sends it with te tell <id> (the Tell box). GET /agent/mail returns your
  queued messages (M-NN each) and marks them delivered; answer EVERY
  message with ack <M-NN> {reply}: POST /agent/ack/<M-NN> {"reply":"..."} —
  only the session a message was delivered to may ack it. Waiting mail also
  rides on top of your next reply (and every MCP tool result), marked
  delivered via=reply — a reply whose first line is a token or a status line
  keeps that line first and carries the block under it. tell <id>
  {text, relay} exists only to relay the human's words — called without
  relay it is refused; an agent never tells another agent on its own
  behalf.`,
    reviewing: `REVIEWING — a second session, never the holder
  Reviewing (a second session, never the holder): query status=in_review lists
  submissions; review <id> {verdict: ok|issues, summary, findings?, needs_human?}
  records your verdict for the human — summary in STE saying
  what you verified and why; findings is the numbered fix list; note and
  report are accepted for one release and render inside it. A brief that
  shows "review question" lines needs one answer each —
  answers: [{source, answer}] keys by the named node; a missing answer
  is refused with the question text. needs_human marks
  "ok, but the human should
  decide" (never auto-accepted). issues is the one send-back path: a holder
  live on this machine keeps the claim and fixes; a dead holder's claim goes
  to ready (branch kept); a holder on another machine keeps its claim and the
  item stays in_review for it. An issues verdict answers 'What cost you
  time, or what surprised you?' — lesson {text, domain?, apps?, machines?}; 'none' is legal.
  After 2 issues verdicts in a row the item
  stays in review for the human. The holder pulls its own submission back
  with withdraw <id> (claim kept). Accept/reject stay human-only.`,
    examples: `EXAMPLES
  T=$(curl -s -X POST ${base}/agent/hello -d '{"agent":"gemini-cli"}' | sed -n 's/^token //p')
  curl -s ${base}/agent/next -H "X-TE-Session: $T"
  curl -s ${base}/agent/brief/MP-0002 -H "X-TE-Session: $T"
  curl -s -X POST ${base}/agent/claim/MP-0002 -H "X-TE-Session: $T"
  curl -s -X POST ${base}/agent/log/MP-0002 -H "X-TE-Session: $T" -d '{"note":"tests green"}'
  curl -s -X POST ${base}/agent/ask/MP-0002 -H "X-TE-Session: $T" -d '{"question":"A or B?","options":["A","B"]}'
  curl -s -X POST ${base}/agent/attach/MP-0002 -H "X-TE-Session: $T" -d '{"path":"mockups/home.png","caption":"home tab mockup"}'
  (attach: omit "domains" to inherit the item's tags — domains is for artifact-specific tags only)
  curl -s -X POST ${base}/agent/submit/MP-0002 -H "X-TE-Session: $T" -d '{"commits":["abc123"],"summary":"the link retries on timeout — added a retry loop in connect"}'`,
  };
}

export function agentGuide(base: string, tools: Map<string, Tool>): string {
  const rows = [...tools.entries()]
    // hello opens the session; overview and rules are named in the header line (TE-0196)
    .filter(([name]) => name !== "hello" && name !== "overview" && name !== "rules")
    .map(([name, t]) => `  ${name.padEnd(8)} ${describeArgs(t.shape).padEnd(34)} ${t.description}`);
  const s = agentGuideSections(base);
  return `TeamEngage — agent interface (plain HTTP)
=========================================
Base URL: ${base}/agent        (loopback only; no MCP needed — use curl)
GET ${base}/agent/overview?role=coder|reviewer|planner|ops — your queue: counts, top ids, next step · GET ${base}/agent/rules — the full rule texts (hello sends your role's line)

${s.rules}

${s.authoring}
${s.writing}
${s.session}

CALLS  (POST with a JSON body, or GET with query args; <id> may go in the path)
  ${"tool".padEnd(8)} ${"args".padEnd(34)} what it does
${rows.join("\n")}
  bye      —                                  end this session (claims stay; hello with the task as label to resume)
  pid      pid                                attach your process id — liveness follows it, not the idle limit
  advise   id, action, plain, reason, risk,   store a recommendation for an item that waits for the human;
           option?                            id lesson:<n> advises on a pending lesson (accept|merge|drop,
                                               merge needs option '#domain:<line>') — HTTP only, no MCP tool
  general-rule title, text, applies?, state?  propose a general rule in state proposed — the human activates it
  result   machine, artifact_hash, verdict,  store an app works|fails result on a machine and build;
           proof?, item?                     proof is required — HTTP only, no MCP tool
  apps     mode?, a?, b?, ws?                read an app matrix or two-machine diff as JSON — HTTP only, no MCP tool
  remember text, kind?, domain?, scope?,     propose a lesson|preference|fact|rule record — it waits
           see?, supersedes?, ws?            in the pending queue for the human's OK; supersedes
                                              names a #domain:n record it becomes the next version of
                                              — HTTP only, no MCP tool
  focus_digest <conv-id>                    digest one conversation — no digest in the body returns
           digest {summary, state?,          the slicer's input ({participants, transcript, model});
           persons?, asks?}, ws?            a digest writes the slice — HTTP only, no MCP tool
  rules    item?                             the live rules matching an item+session — the brief block's overflow list
  rule     <id>                               one rule's text and its see: file (≤120 lines); a retired
                                              rule prints with its (retired: reason) mark
  focus    workspace, apps?, locked?          pin this session's workspace+Apps focus — search,
                                              query, next and propose default to it; work outside
                                              it warns 'outside focus …', a locked focus refuses

${s.ops}

${s.mail}

${s.reviewing}

${s.examples}

Responses are compact text. Errors: "ERROR <CODE>: message" with HTTP 4xx/5xx.
`;
}

export function registerAgentRoutes(app: FastifyInstance, ctx: DaemonCtx): void {
  const sessions = new Map<string, HttpSession>(); // token → session

  // TE-0219: a rediscovered orphan keeps its old token — rebind it to the
  // session discover re-minted so its next call skips a new hello
  agentTokens.rebind = (token, session, wsr) => {
    const binding: AgentBinding = { session, wsr };
    sessions.set(token, { binding, tools: collectTools(binding, ctx) });
    // TE-0004: the recovered token authenticates the re-minted session on
    // MCP connections too — one shared token → session lookup
    ctx.sessions.bindToken(token, session.id);
  };

  void app.register(async (scope) => {
    // agents send JSON with whatever content-type curl picks (-d defaults to
    // form-urlencoded): parse any body as JSON, empty → {}
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => {
      const s = String(body ?? "").trim();
      if (!s) return done(null, {});
      try {
        done(null, JSON.parse(s));
      } catch {
        const err = new Error("body must be JSON") as Error & { statusCode: number };
        err.statusCode = 400;
        done(err, undefined);
      }
    });

    // browsers are not agents: block DNS rebinding and cross-site requests
    scope.addHook("onRequest", async (req, reply) => {
      if (!isLoopbackHost(req.headers.host) || req.headers.origin !== undefined) {
        await reply
          .code(403)
          .type("text/plain")
          .send("ERROR FORBIDDEN: agent API is for local tools, not browsers\n");
      }
    });

    const base = (req: FastifyRequest) => `http://${req.headers.host}`;
    // TE-0286 (T2): a session's waiting mail opens its reply — pass the binding
    // so the block (delivered via=reply) rides on top; hello, bye and
    // sessionless calls pass none and never carry it.
    // TE-0358: meterTool + meterCharsIn meter the protocol cost of the call —
    // the reply's real character count is what the session gets charged.
    const send = async (
      reply: FastifyReply,
      code: number,
      text: string,
      binding?: AgentBinding,
      meterTool?: string,
      meterCharsIn = 0,
    ) => {
      const body = binding
        ? withMailBlock(text, await pendingMailBlock(binding, ctx))
        : text;
      if (meterTool !== undefined && binding?.session) {
        ctx.sessions.recordProtocolCall(binding.session.id, meterTool, meterCharsIn, body.length + 1);
      }
      return reply
        .code(code)
        .type("text/plain; charset=utf-8")
        .send(body.endsWith("\n") ? body : `${body}\n`);
    };

    /** what the call carried in: query + body, as the parser saw them (TE-0358) */
    const meterIn = (req: FastifyRequest): number =>
      JSON.stringify(req.query ?? {}).length + JSON.stringify(req.body ?? {}).length;

    /**
     * TE-0586 / MM4: the `memory_from:` entries that cannot be read — one
     * warning line each, reported once on the hello that opens the
     * session (and on start's implicit hello). A warning never fails the
     * call; the missing source is skipped.
     */
    const memoryWarnings = (binding: AgentBinding): string[] => {
      const wsr = binding.wsr;
      if (!wsr) return [];
      try {
        return new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home).memoryFromWarnings();
      } catch {
        return [];
      }
    };

    /**
     * TE-0358: a sessioned GET /agent is the HTTP tools/list — the agent
     * reads the tool catalog; its size goes on the session's meter.
     */
    const meterGuide = (req: FastifyRequest, chars: number): void => {
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      if (s?.binding.session) ctx.sessions.recordProtocolToolsList(s.binding.session.id, chars);
    };

    scope.get("/agent", async (req, reply) => {
      // TE-0354: no role → the one short text; ?role=<role> and the rules
      // topics carry the detail
      const q = req.query as { role?: unknown };
      if (q.role === undefined) {
        const text = agentsMdText(base(req));
        meterGuide(req, text.length);
        return send(reply, 200, text);
      }
      // a throwaway binding just to list the tools for the guide
      const tools = collectTools({}, ctx);
      const text = agentGuide(base(req), tools);
      meterGuide(req, text.length);
      return send(reply, 200, text);
    });

    scope.post("/agent/hello", async (req, reply) => {
      const b = (req.body ?? {}) as { agent?: unknown; workspace?: unknown };
      const binding: AgentBinding = {};
      const tools = collectTools(binding, ctx);
      const hello = tools.get("hello")!;
      const parsed = z.object(hello.shape).safeParse(b);
      if (!parsed.success) {
        return send(reply, 400, `ERROR USAGE: hello needs {"agent":"<name>"}`);
      }
      const r = await hello.handler(parsed.data, {});
      if (r.isError || !binding.session) return send(reply, statusOf(r), r.content[0].text);
      const token = randomBytes(18).toString("base64url");
      sessions.set(token, { binding, tools });
      // TE-0004: MCP connections presenting this token borrow the session
      ctx.sessions.bindToken(token, binding.session.id);
      const warns = memoryWarnings(binding);
      return send(
        reply,
        200,
        `token ${token}\n${warns.length ? `${warns.join("\n")}\n` : ""}${r.content.map((c) => c.text).join("\n")}`,
        binding,
        "hello",
        meterIn(req),
      );
    });

    /**
     * TE-0584 / MM2: GET /agent/memory — the full matching memory list the
     * `memory:` block's overflow line names. The identity comes from the
     * query (role, model, agent, kind) with the session's declared values as
     * fallback; no identity matches only the empty-audience memories.
     */
    scope.get("/agent/memory", async (req, reply) => {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const str = (k: string) => {
        const v = q[k];
        return typeof v === "string" && v.trim() ? v.trim() : undefined;
      };
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      const binding: AgentBinding = s?.binding ?? {};
      const wsr = pickWorkspace(binding, ctx, str("ws"));
      if ("content" in wsr) {
        return send(
          reply,
          statusOf(wsr),
          wsr.content.map((c) => c.text).join("\n"),
          s?.binding,
          "memory",
          meterIn(req),
        );
      }
      try {
        const sess = s?.binding.session;
        const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
        const identity: MemoryIdentity = {
          role: str("role") ?? sess?.role,
          model: str("model") ?? sess?.model,
          agent: str("agent") ?? sess?.agent,
          kind: str("kind"),
        };
        const lines = memoryListLines(await ops.sessionMemories(identity));
        return send(
          reply,
          200,
          lines.length ? lines.join("\n") : "no matching memories",
          s?.binding,
          "memory",
          meterIn(req),
        );
      } catch (e) {
        const r = errFrom(e);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s?.binding,
          "memory",
          meterIn(req),
        );
      }
    });

    /**
     * TE-0791: POST /agent/route — no session needed. Scores every
     * registered workspace on the cwd and the text and answers the JSON
     * route result: {workspace, apps, alternatives, confident}.
     */
    scope.post("/agent/route", async (req, reply) => {
      const parsed = RoutePost.safeParse(req.body ?? {});
      if (!parsed.success) {
        return send(reply, 400, `ERROR USAGE: route needs {"text"?, "cwd"?}`);
      }
      try {
        const result = routeChat(
          [...ctx.workspaces.entries()].map(([name, wsr]) => ({ name, ws: wsr.ws })),
          { text: parsed.data.text, cwd: parsed.data.cwd },
          { home: ctx.home },
        );
        return send(reply, 200, JSON.stringify(result, null, 2));
      } catch (e) {
        const r = errFrom(e);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
        );
      }
    });

    /** Query args coerced, then the JSON body on top; a path <id> feeds both id and start's item. */
    const mergeArgs = (req: FastifyRequest, id?: string): Record<string, unknown> => {
      const raw: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((req.query ?? {}) as Record<string, unknown>))
        raw[k] = coerce(v);
      Object.assign(raw, (req.body ?? {}) as Record<string, unknown>);
      if (id !== undefined) {
        raw.id = id;
        // TE-0350: /agent/start/<id> — the item goes in the path like every tool's id
        if (raw.item === undefined) raw.item = id;
      }
      return raw;
    };

    const call = async (req: FastifyRequest, reply: FastifyReply) => {
      const { tool, id } = req.params as { tool: string; id?: string };
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      if (!s) {
        // TE-0718: overview is a read-only entry point. It may run before
        // hello; the tool itself picks the requested role pool without
        // registering a session or a claim.
        if (tool === "overview") {
          const binding: AgentBinding = {};
          const tools = collectTools(binding, ctx);
          const t = tools.get("overview")!;
          const parsed = z.object(t.shape).safeParse(mergeArgs(req, id));
          if (!parsed.success) {
            const why = parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; ");
            return send(
              reply,
              400,
              `ERROR USAGE: overview — ${why} (args: ${describeArgs(t.shape)})`,
            );
          }
          const r = await t.handler(parsed.data, {});
          return send(
            reply,
            statusOf(r),
            r.content.map((c) => c.text).join("\n"),
            undefined,
            "overview",
            meterIn(req),
          );
        }
        // TE-0350: start is the first call too — it hellos on a fresh
        // binding, then the reply opens with the minted token like /agent/hello
        if (tool === "start") {
          const binding: AgentBinding = {};
          const tools = collectTools(binding, ctx);
          const t = tools.get("start")!;
          const parsed = z.object(t.shape).safeParse(mergeArgs(req, id));
          if (!parsed.success) {
            const why = parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; ");
            return send(
              reply,
              400,
              `ERROR USAGE: start — ${why} (args: ${describeArgs(t.shape)})`,
            );
          }
          const r = await t.handler(parsed.data, {});
          if (!binding.session) {
            return send(reply, statusOf(r), r.content.map((c) => c.text).join("\n"));
          }
          const fresh = randomBytes(18).toString("base64url");
          sessions.set(fresh, { binding, tools });
          // TE-0004: MCP connections presenting this token borrow the session
          ctx.sessions.bindToken(fresh, binding.session.id);
          const warns = memoryWarnings(binding);
          return send(
            reply,
            statusOf(r),
            `token ${fresh}\n${warns.length ? `${warns.join("\n")}\n` : ""}${r.content.map((c) => c.text).join("\n")}`,
            binding,
            "start",
            meterIn(req),
          );
        }
        return send(
          reply,
          401,
          `ERROR NO_SESSION: POST /agent/hello first, then send ${SESSION_HEADER}`,
        );
      }
      if (tool === "bye") {
        if (s.binding.session) {
          const sess = s.binding.session;
          // TE-0358: bye is a flush point — count the call itself, then
          // write the meter onto a protocol event for the held item
          ctx.sessions.recordProtocolCall(sess.id, "bye", meterIn(req), 4);
          try {
            const wsr =
              s.binding.wsr ??
              (ctx.workspaces.size === 1 ? ctx.workspaces.values().next().value : undefined);
            if (wsr) {
              await new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home).protocolBye(sess);
            }
          } catch {
            /* metering never breaks bye */
          }
          ctx.sessions.disconnect(sess.id);
        }
        sessions.delete(token as string);
        return send(reply, 200, "bye");
      }
      if (tool === "pid") {
        // the spawner (te run) reports the child process it just started —
        // once set, the pid probe (not last_seen) decides liveness
        const pid = Number((req.body as { pid?: unknown } | undefined)?.pid);
        if (!Number.isInteger(pid) || pid <= 0) {
          return send(
            reply,
            400,
            "ERROR USAGE: pid needs {\"pid\":<positive int>}",
            s.binding,
            "pid",
            meterIn(req),
          );
        }
        if (s.binding.session) ctx.sessions.attachPid(s.binding.session.id, pid);
        return send(reply, 200, `pid ${pid}`, s.binding, "pid", meterIn(req));
      }
      if (tool === "general-rule") {
        // TE-0431: an agent proposes one general rule. The file lands in
        // state proposed; the human activates it by editing state: active.
        const parsed = RulePost.safeParse(mergeArgs(req, id));
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: general-rule — ${why} (args: title, text, applies?, state?, ws?)`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = await ruleCall(s.binding, ctx, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      if (tool === "apps") {
        // TE-0444: read the App matrix or a two-machine diff — HTTP only,
        // so the MCP tools/list budget does not grow for a niche ops read.
        if (!id) {
          return send(
            reply,
            400,
            "ERROR USAGE: apps needs the app in the path — /agent/apps/<app>",
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const parsed = AppsRead.safeParse(mergeArgs(req, id));
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: apps — ${why} (args: mode?, a?, b?, ws?)`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = await appsCall(s.binding, ctx, id, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      if (tool === "result") {
        // TE-0443: one app result — HTTP only, like advise, so the MCP
        // tools/list budget does not pay for an ops write few sessions use.
        if (!id) {
          return send(
            reply,
            400,
            "ERROR USAGE: result needs the app in the path — /agent/result/<app>",
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const args = mergeArgs(req, id);
        // mergeArgs also fills item from the path for start. Here the path
        // is the app, not the source item — an explicit body/query item wins,
        // an absent one stays empty so proof or the held claim supplies it.
        const bodyItem = (req.body as { item?: unknown } | undefined)?.item;
        const queryItem = (req.query as { item?: unknown } | undefined)?.item;
        if (bodyItem === undefined && queryItem === undefined) delete args.item;
        const parsed = ResultPost.safeParse(args);
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: result — ${why} (args: machine, artifact_hash, verdict, proof?, item?, ws?)`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = await resultCall(s.binding, ctx, id, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      if (tool === "remember") {
        // TE-0607 / RL3: propose a memory record — HTTP only, like advise,
        // so the MCP tools/list budget does not grow for it.
        const parsed = RememberPost.safeParse(mergeArgs(req, id));
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: remember — ${why} (args: text, kind?, domain?, scope?, see?, supersedes?, ws?)`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = await rememberCall(s.binding, ctx, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      if (tool === "focus") {
        // TE-0793: pin the session's workspace+Apps focus — HTTP + MCP
        // tool; a locked focus refuses every agent change.
        const parsed = FocusPost.safeParse(mergeArgs(req, id));
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: focus — ${why} (args: workspace, apps?, locked?, clear?)`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = applySessionFocus(s.binding, ctx, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      if (tool === "advise") {
        // TE-0362: a recommendation the session stores on an item that
        // waits for the human — HTTP only, no MCP tool (TE-0352 keeps
        // tools/list small)
        const parsed = AdvisePost.safeParse(mergeArgs(req, id));
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: advise — ${why} (args: id, action, plain, reason, risk, option?)`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = await adviseCall(s.binding, ctx, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      if (tool === "focus_digest") {
        // TE-0698: slice one conversation — HTTP only, like advise. No
        // digest in the body returns the slicer's input; a `digest` body
        // writes the model's slice (skipped when digested already).
        if (!id) {
          return send(
            reply,
            400,
            "ERROR USAGE: focus_digest needs the conversation in the path — /agent/focus_digest/<id>",
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const parsed = FocusDigestPost.safeParse(mergeArgs(req));
        if (!parsed.success) {
          const why = parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; ");
          return send(
            reply,
            400,
            `ERROR USAGE: focus_digest — ${why} (digest: {summary, state?, persons?, asks?})`,
            s.binding,
            tool,
            meterIn(req),
          );
        }
        const r = await focusDigestCall(s.binding, ctx, id, parsed.data);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          tool,
          meterIn(req),
        );
      }
      const t = s.tools.get(tool);
      if (!t || tool === "hello")
        return send(
          reply,
          404,
          `ERROR NOT_FOUND: no tool '${tool}' (see GET /agent)`,
          s.binding,
          tool,
          meterIn(req),
        );
      // TE-0584: /agent/rules/<topic> — the path id is the topic, not an item
      const args = mergeArgs(req, id);
      if (tool === "rules" && args.topic === undefined && args.id !== undefined) {
        args.topic = args.id;
      }
      const parsed = z.object(t.shape).safeParse(args);
      if (!parsed.success) {
        const why = parsed.error.issues
          .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
          .join("; ");
        return send(
          reply,
          400,
          `ERROR USAGE: ${tool} — ${why} (args: ${describeArgs(t.shape)})`,
          s.binding,
          tool,
          meterIn(req),
        );
      }
      const r = await t.handler(parsed.data, {});
      return send(
        reply,
        statusOf(r),
        r.content.map((c) => c.text).join("\n"),
        s.binding,
        tool,
        meterIn(req),
      );
    };
    /**
     * TE-0606 / RL2: GET /agent/rules?item=<id> — the full matching rule
     * list the brief block's overflow line names: the same selection the
     * brief runs (item + session scope), with no line cap. Without `item`
     * the call is the rules topic's bare reply, exactly as before RL2.
     * GET /agent/rule/<id> prints one rule's text and its see: detail
     * file — a plans-repo path or `repo:path` — at most 120 lines.
     */
    scope.get("/agent/rules", async (req, reply) => {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const str = (k: string) => {
        const v = q[k];
        return typeof v === "string" && v.trim() ? v.trim() : undefined;
      };
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      const itemRef = str("item");
      if (itemRef === undefined) {
        if (!s) {
          return send(
            reply,
            401,
            `ERROR NO_SESSION: POST /agent/hello first, then send ${SESSION_HEADER}`,
          );
        }
        const t = s.tools.get("rules");
        if (!t) {
          return send(
            reply,
            404,
            `ERROR NOT_FOUND: no tool 'rules' (see GET /agent)`,
            s.binding,
            "rules",
            meterIn(req),
          );
        }
        const r = await t.handler(mergeArgs(req), {});
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          "rules",
          meterIn(req),
        );
      }
      const wsr = pickWorkspace(s?.binding ?? {}, ctx, str("ws"), itemRef);
      if ("content" in wsr) {
        return send(
          reply,
          statusOf(wsr),
          wsr.content.map((c) => c.text).join("\n"),
          s?.binding,
          "rules",
          meterIn(req),
        );
      }
      try {
        const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
        const it = ops.item(itemRef);
        const lines = rulesListLines(
          await ops.rulesForItem(it, s?.binding.session),
          it.meta.id,
        );
        return send(reply, 200, lines.join("\n"), s?.binding, "rules", meterIn(req));
      } catch (e) {
        const r = errFrom(e);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s?.binding,
          "rules",
          meterIn(req),
        );
      }
    });

    scope.get("/agent/rule/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const q = (req.query ?? {}) as Record<string, unknown>;
      const ws = typeof q.ws === "string" && q.ws.trim() ? q.ws.trim() : undefined;
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      const wsr = pickWorkspace(s?.binding ?? {}, ctx, ws);
      if ("content" in wsr) {
        return send(
          reply,
          statusOf(wsr),
          wsr.content.map((c) => c.text).join("\n"),
          s?.binding,
          "rule",
          meterIn(req),
        );
      }
      try {
        const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
        const d = await ops.ruleDetail(id);
        if (!d) {
          return send(
            reply,
            404,
            `ERROR NOT_FOUND: no rule '${id}'`,
            s?.binding,
            "rule",
            meterIn(req),
          );
        }
        const lines = [
          `${d.rule.id} v${d.rule.version} — ${d.rule.text}` +
            (d.rule.retired !== undefined ? ` (retired: ${d.rule.retired})` : ""),
        ];
        if (d.rule.see) {
          if (d.see) {
            lines.push(
              `see: ${d.see.path} (${d.see.total} lines${d.see.total > d.see.lines.length ? ` — first ${d.see.lines.length} shown` : ""})`,
              ...d.see.lines,
            );
          } else {
            lines.push(`see: ${d.rule.see} — file not found`);
          }
        }
        return send(reply, 200, lines.join("\n"), s?.binding, "rule", meterIn(req));
      } catch (e) {
        const r = errFrom(e);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s?.binding,
          "rule",
          meterIn(req),
        );
      }
    });

    /**
     * TE-0825: the opener-skill author's callbacks — HTTP only, like advise,
     * so the MCP tools/list budget does not grow for them. opener-text stores
     * the agent's purpose/triggers/example/hints after validation and
     * re-renders the skill; opener-miss records a wrong opening for the next
     * run; opener-run is the human's manual trigger (a session is still
     * required — it is an agent-facing door, the CLI holds one too).
     */
    scope.post("/agent/opener-text", async (req, reply) => {
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      if (!s?.binding.session) {
        return send(
          reply,
          401,
          `ERROR NO_SESSION: POST /agent/hello first, then send ${SESSION_HEADER}`,
        );
      }
      const b = (req.body ?? {}) as Record<string, unknown>;
      const wsArg = typeof b.workspace === "string" && b.workspace.trim() ? b.workspace.trim() : undefined;
      const wsr = pickWorkspace(s.binding, ctx, wsArg);
      if ("content" in wsr) {
        return send(
          reply,
          statusOf(wsr),
          wsr.content.map((c) => c.text).join("\n"),
          s.binding,
          "opener-text",
          meterIn(req),
        );
      }
      try {
        const apps = openerAppFacts(wsr.ws.plansDir) ?? [];
        const skill = openerSkillFor(wsr.ws.name, ctx.home)?.name ?? `te-${wsr.ws.name}`;
        const res = await submitOpenerText(wsr.ws.plansDir, b, {
          apps,
          allowed: [wsr.ws.name, skill],
          signature: openerAppSignature(apps),
          nowIso: wsr.store.clock.iso(),
        });
        if (!res.ok) {
          return send(
            reply,
            400,
            `ERROR REFUSED: ${res.errors.join("; ")}`,
            s.binding,
            "opener-text",
            meterIn(req),
          );
        }
        await syncGeneratedOpener({
          home: ctx.home,
          name: wsr.ws.name,
          root: wsr.ws.root,
          plansDir: wsr.ws.plansDir,
        });
        return send(
          reply,
          200,
          `ok — opener text stored for '${wsr.ws.name}'; the generated skill re-rendered`,
          s.binding,
          "opener-text",
          meterIn(req),
        );
      } catch (e) {
        const r = errFrom(e);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          "opener-text",
          meterIn(req),
        );
      }
    });

    scope.post("/agent/opener-miss", async (req, reply) => {
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      if (!s?.binding.session) {
        return send(
          reply,
          401,
          `ERROR NO_SESSION: POST /agent/hello first, then send ${SESSION_HEADER}`,
        );
      }
      const b = (req.body ?? {}) as Record<string, unknown>;
      const wsArg = typeof b.workspace === "string" && b.workspace.trim() ? b.workspace.trim() : undefined;
      const wsr = pickWorkspace(s.binding, ctx, wsArg);
      if ("content" in wsr) {
        return send(
          reply,
          statusOf(wsr),
          wsr.content.map((c) => c.text).join("\n"),
          s.binding,
          "opener-miss",
          meterIn(req),
        );
      }
      const field = (k: string) => {
        const v = b[k];
        return typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined;
      };
      const words = field("words");
      const opened = field("opened");
      const correct = field("correct");
      if (!words || !opened || !correct) {
        return send(
          reply,
          400,
          "ERROR USAGE: opener-miss needs {\"words\",\"opened\",\"correct\"} — the user's words, the App it opened, the correct App",
          s.binding,
          "opener-miss",
          meterIn(req),
        );
      }
      try {
        await recordOpenerMiss(wsr.ws.plansDir, { words, opened, correct }, wsr.store.clock.iso());
        return send(
          reply,
          200,
          `ok — wrong opening recorded for '${wsr.ws.name}'; the next author run reads it`,
          s.binding,
          "opener-miss",
          meterIn(req),
        );
      } catch (e) {
        const r = errFrom(e);
        return send(
          reply,
          statusOf(r),
          r.content.map((c) => c.text).join("\n"),
          s.binding,
          "opener-miss",
          meterIn(req),
        );
      }
    });

    scope.post("/agent/opener-run", async (req, reply) => {
      const token = req.headers[SESSION_HEADER];
      const s = typeof token === "string" ? sessions.get(token) : undefined;
      if (!s?.binding.session) {
        return send(
          reply,
          401,
          `ERROR NO_SESSION: POST /agent/hello first, then send ${SESSION_HEADER}`,
        );
      }
      const b = (req.body ?? {}) as Record<string, unknown>;
      const wsArg = typeof b.workspace === "string" && b.workspace.trim() ? b.workspace.trim() : undefined;
      const wsr = pickWorkspace(s.binding, ctx, wsArg);
      if ("content" in wsr) {
        return send(
          reply,
          statusOf(wsr),
          wsr.content.map((c) => c.text).join("\n"),
          s.binding,
          "opener-run",
          meterIn(req),
        );
      }
      const dispatcher = ctx.dispatchers?.get(wsr.ws.name);
      const last = loadOpenerAuthor(wsr.ws.plansDir).last_run;
      const tail = last ? ` last run: ${last.at} ${last.result}${last.detail ? ` (${last.detail})` : ""}` : "";
      if (!dispatcher) {
        return send(
          reply,
          200,
          `note — no dispatcher for '${wsr.ws.name}' on this machine; an opener-author run needs one${tail}`,
          s.binding,
          "opener-run",
          meterIn(req),
        );
      }
      const r = dispatcher.requestOpenerAuthor();
      return send(
        reply,
        200,
        `${r.accepted ? "ok" : "note"} — ${r.note}${tail}`,
        s.binding,
        "opener-run",
        meterIn(req),
      );
    });

    scope.get("/agent/:tool", call);
    scope.post("/agent/:tool", call);
    scope.get("/agent/:tool/:id", call);
    scope.post("/agent/:tool/:id", call);
  });
}
