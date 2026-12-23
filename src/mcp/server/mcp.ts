import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import YAML from "yaml";
import { z } from "zod";
import type { DaemonCtx, WorkspaceRuntime } from "../../daemon/server/context.js";
import type { Session } from "../../core/model/session.js";
import { ancestorPids } from "../../daemon/sessions/sessions.js";
import { sameWorkspaceName } from "../../core/config/config.js";
import { WorkspaceOps } from "../../daemon/api/ops.js";
import type { Message } from "../../daemon/store/mail.js";
import { errText, okText, CLIENT_PID_HEADER, type ToolResult } from "../format.js";
import { isToolResult, resolveAppForSession } from "../tools/read.js";
import { ProtocolMeter } from "../../core/metrics/protocol.js";
import { idPrefix, isItemId } from "../../core/address/refs.js";
import { repoSkillsDir, workspacePackSkillSources, workspaceSkillSources } from "../../cli/commands/skills.js";
import { SERVER_INFO } from "../server-info.js";
import { READY_STATUS, REVIEW_ACTION } from "../pack.js";
import { registerHumanTools } from "../tools/human.js";
import { routeChat } from "../../core/route/route.js";
import { eventFileName } from "../../core/events/log.js";

/**
 * Sent at initialize — MCP clients put it in the agent's system prompt.
 * TE-0314: only the rules that apply in every session live here; the how-to
 * is in the te-* skills and the GET /agent protocol text (AUTHORING_RULES
 * stays in its AUTHORING section).
 */
export const MCP_INSTRUCTIONS = `TeamEngage coordinates the human's plans and the agents working on them.
Workflow: start {item or pick} — one call that registers, claims and briefs → log / ask →
submit. Claim before touching code and work only in the paths the reply returns. Ask instead
of guessing. Never mark work done, never git push — the human approves and accepts. Change
state only through these tools. Never edit or remove the "te:" frontmatter line, never edit
files under .teamengage/, never move files into done/. Scope is the human's — never widen a
task's Touches or acceptance; wider work goes through propose as a new task. Write every text
the human reads in STE (ASD-STE100): short sentences, one idea each, active voice, plain
words; technical names stay as-is.
The how-to lives in the te-* skills — fetch the one for your job (te-work to implement a
task, te-review for a submission, te-plan to break a goal down, te-discuss for saved chats,
te-ops for playbooks, te-tag for domains). GET /agent prints the same protocol with the
authoring rules.`;

/**
 * MCP over Streamable HTTP (DESIGN §6.1, §7). Mounted at `/mcp` on the daemon
 * (bearer-token auth is enforced globally by the daemon's auth hook).
 *
 * One MCP connection = one TeamEngage session after `hello` — the binding is
 * keyed by the transport's mcp-session-id, so agents never pass credentials
 * to tools.
 */

export interface AgentBinding {
  session?: Session;
  wsr?: WorkspaceRuntime;
  /** Local client pid from the `x-te-client-pid` header (set by the shim). */
  clientPid?: number;
  /** The tool profile this connection serves — undefined means full. */
  profile?: McpRole;
  /**
   * Protocol cost buffered before a session exists (TE-0358): tools/list
   * replies and calls the client made before hello — folded into the
   * session's meter on the first call after binding.
   */
  protocolPending?: ProtocolMeter;
  /**
   * TE-0592: the connection presented an agent session token
   * (`x-te-session` on a /mcp request). The human-seat tools refuse once
   * this is set — the seat answers as the human or not at all.
   */
  agentSession?: boolean;
  /**
   * TE-0004: the `x-te-session` value this connection presented. Kept so
   * later requests can tell an unbound token from a dead one — never
   * printed in a reply or a log.
   */
  agentToken?: string;
  /**
   * TE-0004: `session` was lent by an agent token or by process ancestry,
   * not minted on this connection — the connection borrows it, so its close
   * must not end it (the session ends on bye, agent exit or dispatch stop).
   */
  borrowedSession?: boolean;
  /**
   * TE-0004: clock ms when an unresolvable agent token was first seen on
   * this connection — hello/start refuse until the token resolves (the
   * dispatcher rebinds it after a restart) or the grace ends.
   */
  unknownTokenAt?: number;
  /** TE-0719: the profiles list has been served once on this connection. */
  toolsListed?: boolean;
}

/* --- Tool profiles (TE-0315, epic TE-0312) -------------------------------- */

/**
 * The one table that defines who sees which tools. A profile is chosen at
 * connect time (`?profile=<name>` on `/mcp`, or `te mcp --profile` /
 * `TE_MCP_PROFILE` through the shim) — clients cache tools/list and
 * notifications/tools/list_changed is not reliable across them, so the set
 * never changes inside a session. Absent or `full` serves every registered
 * tool: a tool in no profile stays in `full`.
 */
export const TOOL_PROFILES = {
  coder: [
    "start",
    "brief",
    "rules",
    "log",
    "ask",
    "note",
    "think",
    "submit",
    "handoff",
    "release",
    "mail",
    "propose",
    "flag_drop",
    "batch_propose",
    "mandate_propose",
    "focus",
  ],
  reviewer: [
    "start",
    "brief",
    "query",
    "view",
    "search",
    "history",
    "overview",
    "rules",
    "actions",
    REVIEW_ACTION,
    "ask",
    "mail",
    "why",
    "focus",
  ],
  planner: [
    "brief",
    "query",
    "view",
    "search",
    "history",
    "graph",
    "overview",
    "rules",
    "actions",
    "propose",
    "edit",
    "vet",
    "capture",
    "promote",
    "mkdir",
    "rename",
    "mv",
    "rm",
    "note",
    "think",
    "simple",
    "ask",
    "answer_peer",
    "mail",
    "attach",
    "supersede",
    "flag_drop",
    "lesson",
    "repo_context",
    "why",
    "batch_propose",
    "batch_status",
    "batch_report",
    "mandate_propose",
    "focus",
  ],
  ops: [
    "start",
    "brief",
    "overview",
    "rules",
    "log",
    "note",
    "think",
    "ask",
    "answer_peer",
    "submit",
    "handoff",
    "release",
    "mail",
    "flag_drop",
    "dispatch_block",
    "why",
    "batch_status",
    "batch_report",
    "mandate_propose",
    "focus",
  ],
  /**
   * TE-0592: the human seat — a chat agent with no shell reaches the
   * human's levers. The profile mints no agent session (hello/start
   * refuse below) and its tools refuse any call that carries an agent
   * session token, so the seat always answers as the human.
   */
  human: [
    "dispatch_report",
    "dispatch_stop",
    "dispatch_pause",
    "dispatch_resume",
    "dispatch_block",
    "dispatch_unblock",
    "status",
    "answer",
    "batch_confirm",
    "mandate_list",
    "mandate_show",
    "mandate_amend",
    "mandate_confirm",
    "mandate_pause",
    "mandate_resume",
    "mandate_end",
    "mandate_ack",
  ],
  /**
   * TE-0353: the default for a connection that names no profile — the tools
   * each role needs to start and to read, plus `tools` (lists the profiles a
   * reconnect may select). Declared last so a NOT_IN_PROFILE hint never
   * points at it when a role profile would do.
   */
  core: [
    "start",
    "brief",
    "overview",
    "query",
    "view",
    "search",
    "rules",
    "actions",
    "ask",
    "mail",
    "tools",
    "route",
    "focus",
  ],
} as const;

export type McpRole = keyof typeof TOOL_PROFILES;
export type McpProfile = McpRole | "full";
export const MCP_PROFILE_NAMES: readonly McpProfile[] = [
  ...(Object.keys(TOOL_PROFILES) as McpRole[]),
  "full",
];

export function isMcpProfile(name: string): name is McpProfile {
  return name === "full" || name in TOOL_PROFILES;
}

/** Profiles whose tools/list serves `name` — `full` always has it. */
export function profilesHaving(name: string): string[] {
  const out: string[] = (Object.keys(TOOL_PROFILES) as McpRole[]).filter((p) =>
    (TOOL_PROFILES[p] as readonly string[]).includes(name),
  );
  out.push("full");
  return out;
}

/**
 * The IDE config line that selects the first profile serving `name`
 * (TE-0353): `profilesHaving` lists roles first, `full` last — the first
 * entry is the narrowest working profile.
 */
export function profileConfigLine(name: string): string {
  return `"args": ["mcp", "--profile", "${profilesHaving(name)[0]}"]`;
}

/** The `tools` tool reply — every profile and what it serves (TE-0353). */
function profilesText(current?: McpRole): string {
  const lines = (Object.keys(TOOL_PROFILES) as McpRole[]).map((p) => {
    const mark = p === current ? " (this connection)" : "";
    return `profile ${p} (${TOOL_PROFILES[p].length})${mark}: ${TOOL_PROFILES[p].join(", ")}`;
  });
  lines.push(`profile full${current === undefined ? " (this connection)" : ""}: every registered tool`);
  lines.push(`widen: reconnect with "args": ["mcp", "--profile", "<name>"] — or /mcp?profile=<name>`);
  // TE-0352: the old names the list no longer shows — callable one version
  lines.push(
    `aliases (one version, replies name the replacement): ${Object.keys(TOOL_ALIASES).join(", ")}`,
  );
  return lines.join("\n");
}

/**
 * The profile a `?profile=`-less connection serves (TE-0353): `full` only
 * when every registered workspace sets `mcp_default_profile: full` — one
 * workspace opting out must not slim another's connections; `core`
 * otherwise (and with no workspace registered).
 */
function defaultProfile(ctx: DaemonCtx): "core" | "full" {
  const all = [...ctx.workspaces.values()];
  return all.length > 0 && all.every((w) => w.ws.config.mcp_default_profile === "full")
    ? "full"
    : "core";
}

function clientPidOf(req: FastifyRequest): number | undefined {
  const raw = req.headers[CLIENT_PID_HEADER];
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/* --- Borrowed agent sessions (TE-0004) ------------------------------------ */

/**
 * How long an MCP connection that presented an agent token the daemon does
 * not know yet may keep retrying hello/start. After a daemon restart the
 * dispatcher's orphan scan rebinds the recovered TE_SESSION tokens
 * (TE-0219) — the connection's next calls are the retries; past the grace
 * the refusal turns into a clear error with the next step.
 */
export const UNKNOWN_SESSION_TOKEN_GRACE_MS = 120_000;

/**
 * The dispatched session whose agent process is the nearest ancestor of
 * the MCP client pid — step 4 of TE-0004: a `te mcp` without TE_SESSION
 * that runs below a dispatched agent still belongs to that agent's
 * session. The nearest ancestor wins when agent processes nest.
 */
function sessionByAncestry(ctx: DaemonCtx, clientPid: number): Session | undefined {
  const ancestors = ancestorPids(clientPid);
  if (!ancestors.length) return undefined;
  let best: Session | undefined;
  let bestAt = Infinity;
  for (const s of ctx.sessions.list()) {
    if (s.pid === undefined) continue;
    const at = ancestors.indexOf(s.pid);
    if (at !== -1 && at < bestAt) {
      best = s;
      bestAt = at;
    }
  }
  return best;
}

/**
 * TE-0004: give an MCP connection the session its agent already owns.
 * Runs on every request until the connection holds one: an `x-te-session`
 * token that resolves to a live session binds it (and re-binds after the
 * dispatcher restores tokens post-restart); a token that resolves to
 * nothing stamps `unknownTokenAt` so hello/start can refuse with the
 * retry-then-error rule; with no token, a `te mcp` process below a
 * dispatched agent's pid borrows that agent's session. A borrowed session
 * that ended since the last request is dropped so the token's dead state
 * gives the terminal refusal.
 */
export function resolveBorrowedSession(
  binding: AgentBinding,
  ctx: DaemonCtx,
  token: string | undefined,
): void {
  if (binding.session) {
    if (binding.borrowedSession && !ctx.sessions.isLive(binding.session.id)) {
      delete binding.session;
      delete binding.borrowedSession;
      delete binding.wsr;
    } else {
      return;
    }
  }
  if (token) {
    binding.agentSession = true;
    binding.agentToken = token;
    const state = ctx.sessions.tokenState(token);
    if (state === "live") {
      const s = ctx.sessions.sessionForToken(token)!;
      binding.session = s;
      binding.borrowedSession = true;
      delete binding.unknownTokenAt;
      if (!binding.wsr && s.workspace) binding.wsr = workspaceByName(ctx, s.workspace);
      return;
    }
    // 'unknown' tokens get the restart grace window; 'ended' ones are dead.
    // Either way the ancestry fallback still applies.
    if (state === "unknown") binding.unknownTokenAt ??= ctx.sessions.now();
  }
  if (binding.clientPid !== undefined) {
    const s = sessionByAncestry(ctx, binding.clientPid);
    if (s) {
      binding.session = s;
      binding.borrowedSession = true;
      delete binding.unknownTokenAt;
      if (!binding.wsr && s.workspace) binding.wsr = workspaceByName(ctx, s.workspace);
    }
  }
}

/**
 * TE-0004: the refusal hello/start give a connection that presented an
 * agent token which resolved to no session. A token whose session ended is
 * dead at once. An unknown token inside the grace window gets a retry
 * answer (the dispatcher may still rebind it); past it, a clear error
 * names the next step. A connection with this block never mints a
 * session — that is what keeps one dispatched agent at one session.
 */
export function unknownAgentToken(binding: AgentBinding, ctx: DaemonCtx): ToolResult | undefined {
  if (!binding.agentSession || binding.session || !binding.agentToken) return undefined;
  if (ctx.sessions.tokenState(binding.agentToken) === "ended") {
    return errText(
      "NO_SESSION",
      'session token ended — this connection does not mint sessions; next: restart "te mcp" without TE_SESSION, then hello',
    );
  }
  const waited =
    binding.unknownTokenAt === undefined ? 0 : ctx.sessions.now() - binding.unknownTokenAt;
  if (waited < UNKNOWN_SESSION_TOKEN_GRACE_MS) {
    return errText(
      "NO_SESSION",
      "session token not recognized yet — after a daemon restart the dispatcher rebinds it; retry",
    );
  }
  return errText(
    "NO_SESSION",
    'unknown session token — this connection does not mint sessions; next: restart "te mcp" without TE_SESSION (or with the TE_URL of the right daemon), then hello',
  );
}

/** The `x-te-session` header value of one request, when present. */
function agentTokenOf(req: FastifyRequest): string | undefined {
  const raw = req.headers["x-te-session"];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === "string" && v ? v : undefined;
}

export interface McpDeps {
  ctx: DaemonCtx;
  /** Per-connection tool registrars (read tools, write tools). */
  tools: (server: McpServer, binding: AgentBinding, ctx: DaemonCtx) => void;
}

const sessions = new Map<
  string,
  {
    transport: StreamableHTTPServerTransport;
    server: McpServer;
    hiddenTools: Set<string>;
    profile?: McpRole;
    binding: AgentBinding;
  }
>();

/* --- Skills over MCP (SEP-2640) ----------------------------------------- */

/** The skills extension id — declared in capabilities.extensions. */
const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** Cache fields SEP-2640 puts on skills/list|get results. */
const SKILL_CACHE = { ttlMs: 5 * 60 * 1000, cacheScope: "public" } as const;

const TEXT_MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".csv": "text/csv",
  ".html": "text/html",
  ".sh": "text/x-shellscript",
  ".py": "text/x-python",
  ".js": "text/javascript",
  ".ts": "text/typescript",
};

const mimeOf = (rel: string) => TEXT_MIME[extname(rel).toLowerCase()] ?? "application/octet-stream";

interface SkillFile {
  rel: string; // path inside the skill dir, "/" separated
  path: string; // absolute path on disk
  uri: string; // skill://<name>/<rel>
  size: number;
  digest: string; // sha256:<hex>
}

interface SkillEntry {
  name: string; // frontmatter name (dir basename as fallback)
  description?: string; // frontmatter description
  uri: string; // the SKILL.md file's uri
  frontmatter: Record<string, unknown>;
  files: SkillFile[]; // SKILL.md first
}

function parseFrontmatter(text: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const doc = m ? (YAML.parse(m[1]) as unknown) : undefined;
  return doc !== null && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
}

function walkFiles(dir: string, sub = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, sub), { withFileTypes: true })) {
    const rel = sub ? `${sub}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walkFiles(dir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

function skillUri(name: string, rel: string): string {
  return new URL(`skill://${name}/${rel.split("/").map(encodeURIComponent).join("/")}`).toString();
}

/** Scan one skill folder and build its file manifest. */
function scanSkillDir(dir: string, fallbackName: string): SkillEntry | undefined {
  const skillMd = join(dir, "SKILL.md");
  if (!existsSync(skillMd)) return undefined;
  const frontmatter = parseFrontmatter(readFileSync(skillMd, "utf8"));
  const name = typeof frontmatter.name === "string" && frontmatter.name ? frontmatter.name : fallbackName;
  const files = walkFiles(dir)
    .sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)))
    .map((rel) => {
      const path = join(dir, rel);
      const buf = readFileSync(path);
      return {
        rel,
        path,
        uri: skillUri(name, rel),
        size: buf.length,
        digest: `sha256:${createHash("sha256").update(buf).digest("hex")}`,
      };
    });
  return {
    name,
    description: typeof frontmatter.description === "string" ? frontmatter.description : undefined,
    uri: files[0].uri, // SKILL.md sorts first
    frontmatter,
    files,
  };
}

/** Scan the repo's skills/ and build each skill's file manifest once. */
function loadSkills(): SkillEntry[] {
  let root: string;
  try {
    root = repoSkillsDir();
  } catch {
    return []; // no skills/ next to this build — nothing to serve
  }
  const out: SkillEntry[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const skill = scanSkillDir(join(root, e.name), e.name);
    if (skill) out.push(skill);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The pack skills the session's bound workspace resolves (TE-0521). A
 * connection without a workspace serves no pack skill; a pack that fails to
 * load here fails closed — the workspace loader owns the validation error.
 */
function loadBoundPackSkills(binding: AgentBinding): SkillEntry[] {
  if (!binding.wsr) return [];
  try {
    return workspacePackSkillSources(binding.wsr.ws)
      .map((source) => scanSkillDir(source.sourceDir, source.skill))
      .filter((skill): skill is SkillEntry => skill !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * The workspace's own skills under `<task folder>/skills/` (TE-0746) —
 * served to a session bound to that workspace only, beside its pack
 * skills. A name collision with a kernel or pack skill is refused at the
 * source; a failure here fails closed the same way the pack loader does.
 */
function loadBoundWorkspaceSkills(binding: AgentBinding): SkillEntry[] {
  if (!binding.wsr) return [];
  try {
    return workspaceSkillSources(binding.wsr.ws)
      .map((source) => scanSkillDir(source.sourceDir, source.skill))
      .filter((skill): skill is SkillEntry => skill !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** Every workspace-scoped skill the bound session may see: pack + workspace. */
function loadBoundSkills(binding: AgentBinding): SkillEntry[] {
  return [...loadBoundPackSkills(binding), ...loadBoundWorkspaceSkills(binding)];
}

const skillManifest = (s: SkillEntry) => ({
  uri: s.uri,
  frontmatter: s.frontmatter,
  resources: s.files.map((f) => ({ uri: f.uri, digest: f.digest, size: f.size })),
});

const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).passthrough().optional(),
});

const SkillsGetRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string() }).passthrough(),
});

/**
 * Serve the repo's skills/ tree over MCP (SEP-2640): declare the resources
 * capability and the io.modelcontextprotocol/skills extension, register
 * every file under skills/<name>/ as a skill:// resource, and answer
 * skills/list|get — the two methods a server declaring the extension must
 * implement. TE-0521: the bound workspace's pack skills join the same
 * surface through one dynamic resource template; TE-0746 adds the
 * workspace's own `<task folder>/skills/` skills beside them. Another
 * workspace's skills are neither listed nor readable on the connection.
 */
function registerSkills(server: McpServer, binding: AgentBinding): void {
  server.server.registerCapabilities({
    resources: {},
    extensions: { [SKILLS_EXTENSION]: {} },
  });
  const kernelSkills = loadSkills();
  const visibleSkills = () =>
    [...kernelSkills, ...loadBoundSkills(binding)].sort((a, b) => a.name.localeCompare(b.name));
  const resourceBody = (uri: URL, f: SkillFile) => {
    const mime = mimeOf(f.rel);
    const buf = readFileSync(f.path);
    return {
      contents: [
        mime === "application/octet-stream"
          ? { uri: uri.toString(), mimeType: mime, blob: buf.toString("base64") }
          : { uri: uri.toString(), mimeType: mime, text: buf.toString("utf8") },
      ],
    };
  };
  const resourceEntry = (s: SkillEntry, f: SkillFile) => ({
    uri: f.uri,
    name: s.name,
    title: `${s.name}/${f.rel}`,
    description: s.description,
    mimeType: mimeOf(f.rel),
    size: f.size,
  });
  for (const s of kernelSkills) {
    for (const f of s.files) {
      server.registerResource(
        s.name,
        f.uri,
        { title: `${s.name}/${f.rel}`, description: s.description, mimeType: mimeOf(f.rel), size: f.size },
        async (uri) => resourceBody(uri, f),
      );
    }
  }
  server.registerResource(
    "workspace-skills",
    new ResourceTemplate("skill://{name}/{+rel}", {
      list: async () => ({
        resources: loadBoundSkills(binding).flatMap((s) => s.files.map((f) => resourceEntry(s, f))),
      }),
    }),
    { title: "workspace pack and skills" },
    async (uri) => {
      const file = loadBoundSkills(binding)
        .flatMap((s) => s.files)
        .find((f) => f.uri === uri.toString());
      if (!file) throw new McpError(ErrorCode.InvalidParams, `Resource ${uri} not found`);
      return resourceBody(uri, file);
    },
  );
  server.server.setRequestHandler(SkillsListRequestSchema, () => ({
    resultType: "complete",
    skills: visibleSkills().map(skillManifest),
    ...SKILL_CACHE,
  }));
  server.server.setRequestHandler(SkillsGetRequestSchema, (req) => {
    let uri = req.params.uri;
    try {
      uri = new URL(uri).toString();
    } catch {
      /* not a URL — it just won't match */
    }
    const s = visibleSkills().find((e) => e.uri === uri || e.uri === req.params.uri);
    if (!s) throw new McpError(ErrorCode.InvalidParams, `skill ${req.params.uri} not found`);
    return { resultType: "complete", skill: skillManifest(s), ...SKILL_CACHE };
  });
}

/**
 * TE-0592: on the human profile no call may mint an agent session — the
 * seat answers as the human or not at all. `start` is already hidden there;
 * `hello` stays callable as an alias on every profile, so both are refused
 * by name.
 */
const HUMAN_SESSION_TOOLS = new Set(["hello", "start"]);
const HUMAN_SESSION_REFUSAL =
  "the human profile serves the human seat only — it mints no agent session";

export function createMcpServer(
  deps: McpDeps,
  profile?: McpRole,
): {
  server: McpServer;
  binding: AgentBinding;
  /** Registered tools this profile hides — kept for the tools/call error. */
  hiddenTools: Set<string>;
} {
  const server = new McpServer(SERVER_INFO, { instructions: MCP_INSTRUCTIONS });
  const binding: AgentBinding = { profile };
  const hiddenTools = new Set<string>();
  const visible = profile ? new Set<string>(TOOL_PROFILES[profile]) : undefined;
  // TE-0286 (T2): every tool result of a session with waiting mail opens with
  // the message block — wrap registerTool so the read/write tools get it with
  // no per-tool code. hello is the exception: its reply starts the session.
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    meta: unknown,
    handler: (args: never, extra: never) => Promise<ToolResult> | ToolResult,
  ) => unknown;
  server.registerTool = ((name: string, meta: unknown, handler: (args: never, extra: never) => Promise<ToolResult> | ToolResult) => {
    // TE-0352: a twin's old name stays callable one version as a hidden
    // alias — its reply ends with the line naming the replacing call, and
    // the tools/list filter (on the transport) keeps it out of the list.
    const aliased = TOOL_ALIASES[name] ? withAliasNote(name, handler) : handler;
    // TE-0592: the human seat never mints an agent session
    const inner =
      profile === "human" && HUMAN_SESSION_TOOLS.has(name)
        ? () => errText("UNAUTHORIZED", HUMAN_SESSION_REFUSAL)
        : aliased;
    const tool = registerTool(name, meta, async (args: never, extra: never) => {
      // TE-0358: the daemon meters its own protocol cost — characters the
      // call took in and the reply sent back, per tool, per session. Calls
      // before hello buffer on the binding and fold in once a session is.
      const charsIn = JSON.stringify(args ?? {}).length;
      const r = await inner(args, extra);
      const out = name === "hello" ? r : toolResultWithMailBlock(r, await pendingMailBlock(binding, deps.ctx));
      const charsOut = JSON.stringify(out).length;
      if (binding.session) {
        if (binding.protocolPending) {
          deps.ctx.sessions.mergeProtocolMeter(binding.session.id, binding.protocolPending);
          delete binding.protocolPending;
        }
        deps.ctx.sessions.recordProtocolCall(binding.session.id, name, charsIn, charsOut);
      } else {
        (binding.protocolPending ??= new ProtocolMeter()).recordCall(name, charsIn, charsOut);
      }
      return out;
    }) as { enabled: boolean };
    // TE-0315: out-of-profile tools stay registered but hidden — the flag is
    // set directly: RegisteredTool.update() fires list_changed, noise for a
    // set fixed at connect. hiddenTools feeds the named tools/call error.
    // TE-0352: an alias is callable on every profile — never disabled.
    if (visible && !visible.has(name) && !TOOL_ALIASES[name]) {
      tool.enabled = false;
      hiddenTools.add(name);
    }
    return tool;
  }) as unknown as McpServer["registerTool"];
  deps.tools(server, binding, deps.ctx);
  // TE-0592: the human-seat tools register only on the human profile —
  // every agent profile (full included) never lists them
  if (profile === "human") registerHumanTools(server, binding, deps.ctx);
  // TE-0353: `tools` lists the profiles a reconnect may select — a meta
  // tool on the profiles themselves, registered here so the `core`
  // profile's discovery path works on every connection that has it.
  server.registerTool(
    "tools",
    {
      description: "The tool profiles a connection may serve — widen at connect time.",
      inputSchema: { full: z.boolean().optional() },
    },
    ({ full }: { full?: boolean }) => {
      if (binding.toolsListed && !full) {
        return okText("profiles unchanged — tools full:true resends all");
      }
      binding.toolsListed = true;
      return okText(profilesText(binding.profile));
    },
  );
  // TE-0791: `route` scores every registered workspace on a chat text or
  // a cwd and answers {workspace, apps, alternatives, confident} — the
  // same data POST /agent/route gives, read-only, no session needed.
  server.registerTool(
    "route",
    {
      description:
        "Route a chat text or folder to its workspace and Apps; app = one name → <workspace>:<app>. Read-only.",
      inputSchema: {
        text: z.string().optional(),
        cwd: z.string().optional(),
        app: z.string().optional(),
      },
    },
    ({ text, cwd, app }: { text?: string; cwd?: string; app?: string }) => {
      try {
        // TE-0864: one name is an identity lookup, not a routing score — the
        // two inputs never mix, so a folder hint cannot decide an owner
        if (app !== undefined) {
          if (text !== undefined || cwd !== undefined) {
            return errText("USAGE", "route takes app alone, or text and cwd");
          }
          const found = resolveAppForSession(binding, deps.ctx, app);
          return isToolResult(found) ? found : okText(JSON.stringify(found, null, 2));
        }
        const result = routeChat(
          [...deps.ctx.workspaces.entries()].map(([name, wsr]) => ({ name, ws: wsr.ws })),
          { text, cwd },
          { home: deps.ctx.home },
        );
        return okText(JSON.stringify(result, null, 2));
      } catch (e) {
        return errText("ERROR", (e as Error).message);
      }
    },
  );
  // TE-0793: `focus` pins the session's workspace+Apps — search, query,
  // next and propose default to it until scope=all widens one call. A
  // locked focus refuses agent changes (the human unlocks it, TE-0795);
  // TE-0795 adds clear — an unlocked focus can be removed again.
  server.registerTool(
    "focus",
    {
      description:
        "Pin this session's focus — workspace and Apps; locked refuses later agent changes; clear removes an unlocked focus.",
      inputSchema: {
        workspace: z.string().optional(),
        apps: z.array(z.string()).optional(),
        locked: z.boolean().optional(),
        clear: z.boolean().optional(),
      },
    },
    (args: SessionFocusInput) => applySessionFocus(binding, deps.ctx, args),
  );
  registerSkills(server, binding);
  return { server, binding, hiddenTools };
}

interface ItemWorkspaceRoute {
  id: string;
  prefix: string;
  owners: Array<[string, WorkspaceRuntime]>;
  /** TE-0669: the prefix belongs to the superglobal workspace — its nodes
   *  are shared facts, never work items an agent can claim. */
  superglobal?: boolean;
}

function itemWorkspaceRoute(ctx: DaemonCtx, item?: string): ItemWorkspaceRoute | undefined {
  if (!item) return undefined;
  const id = item.trim().toUpperCase();
  if (!isItemId(id)) return undefined;
  const prefix = idPrefix(id);
  const owners = [...ctx.workspaces.entries()].filter(([, wsr]) => wsr.ws.prefixToProject.has(prefix));
  const superglobal = ctx.superGlobal?.ws.prefixToProject.has(prefix) === true;
  return { id, prefix, owners, ...(superglobal ? { superglobal: true } : {}) };
}

function workspaceKey(ctx: DaemonCtx, needle: WorkspaceRuntime): string {
  for (const [name, wsr] of ctx.workspaces) if (wsr === needle) return name;
  return needle.ws.name;
}

function pickWorkspace(
  binding: AgentBinding,
  ctx: DaemonCtx,
  name?: string,
  item?: string,
  preferFocus = false,
): WorkspaceRuntime | ToolResult {
  const route = itemWorkspaceRoute(ctx, item);
  if (route?.superglobal) return errText("NOT_FOUND", "superglobal objects are not work items");
  const bound = binding.wsr;
  const boundName = bound ? workspaceKey(ctx, bound) : undefined;

  // TE-0719: an explicit workspace is a selection, not a hint. Once the
  // connection is bound — read-only or with a live working session — a
  // conflicting name is an error; it never falls back to the bound one.
  if (name) {
    const requested = ctx.workspaces.get(name);
    if (!requested) return errText("NOT_FOUND", `workspace '${name}' not registered`);
    if (bound && bound !== requested) {
      return errText(
        "CONFLICT",
        `workspace '${name}' conflicts — this connection is bound to workspace '${boundName}'; start a new connection there`,
      );
    }
    if (route?.owners.length === 1 && route.owners[0][1] !== requested) {
      const owner = route.owners[0][0];
      return errText(
        "CONFLICT",
        `item ${route.id} routes to workspace '${owner}' — workspace '${name}' does not own prefix '${route.prefix}'`,
      );
    }
    if (route && route.owners.length > 1 && !route.owners.some(([, wsr]) => wsr === requested)) {
      return errText(
        "CONFLICT",
        `item ${route.id} does not belong to workspace '${name}' — prefix '${route.prefix}' is ambiguous`,
      );
    }
    return (binding.wsr = requested);
  }

  if (route && route.owners.length > 1) {
    if (bound && route.owners.some(([, wsr]) => wsr === bound)) return bound;
    const names = route.owners.map(([n]) => `'${n}'`).join(" and ");
    return errText(
      "AMBIGUOUS",
      `item id prefix '${route.prefix}' is ambiguous — workspaces ${names} share it`,
    );
  }
  // TE-0793: the focus-defaulted calls (search, query, next, propose)
  // resolve a session's pinned focus workspace for THIS call when they
  // name none — per call only; binding.wsr keeps the hello binding so an
  // explicit workspace arg still answers to it
  if (preferFocus && binding.session?.focus) {
    const fwsr = workspaceByName(ctx, binding.session.focus.workspace);
    if (fwsr) return fwsr;
  }
  if (bound) {
    if (route?.owners.length === 1 && bound !== route.owners[0][1]) {
      const owner = route.owners[0][0];
      return errText(
        "CONFLICT",
        `item ${route.id} routes to workspace '${owner}' — this session is bound to workspace '${boundName}'; start a new session there`,
      );
    }
    return bound;
  }
  if (route?.owners.length === 1) return (binding.wsr = route.owners[0][1]);
  // TE-0793: a pinned session focus names its workspace — a call that
  // names no workspace works there instead of refusing 'workspace required'
  const focusWs = binding.session?.focus?.workspace;
  if (focusWs) {
    const wsr = workspaceByName(ctx, focusWs);
    if (wsr) return (binding.wsr = wsr);
  }
  if (ctx.workspaces.size === 1) return (binding.wsr = ctx.workspaces.values().next().value!);
  return errText("USAGE", `workspace required (have: ${[...ctx.workspaces.keys()].join(", ")})`);
}

/** The registered workspace a name resolves to — exact, then case-insensitive. */
function workspaceByName(ctx: DaemonCtx, name: string): WorkspaceRuntime | undefined {
  const exact = ctx.workspaces.get(name);
  if (exact) return exact;
  for (const [key, wsr] of ctx.workspaces) {
    if (sameWorkspaceName(key, name)) return wsr;
  }
  return undefined;
}

/**
 * TE-0862 / E6-06: an observational snapshot of the session's write authority.
 * The federated read path compares it around a read. Building it never calls
 * pickWorkspace and never mutates the binding: `operationWorkspace` is the
 * bound workspace ordinary writes use, while `focusDefaultWorkspace` is the
 * workspace a focus-defaulted write (for example propose) would pick for this
 * session state. Claims live in the stores and are compared separately.
 */
export interface WriteContextSnapshot {
  boundWorkspace?: string;
  operationWorkspace?: string;
  focusDefaultWorkspace?: string;
  sessionWorkspace?: string;
  role?: Session["role"];
  focus?: Session["focus"];
  profile?: McpRole;
}

export function snapshotWriteContext(binding: AgentBinding, ctx: DaemonCtx): WriteContextSnapshot {
  const bound = binding.wsr ? workspaceKey(ctx, binding.wsr) : undefined;
  const session = binding.session;
  const focusWs = session?.focus ? workspaceByName(ctx, session.focus.workspace) : undefined;
  const focusDefault = focusWs ? workspaceKey(ctx, focusWs) : bound;
  return {
    ...(bound !== undefined ? { boundWorkspace: bound, operationWorkspace: bound } : {}),
    ...(focusDefault !== undefined ? { focusDefaultWorkspace: focusDefault } : {}),
    ...(session?.workspace !== undefined ? { sessionWorkspace: session.workspace } : {}),
    ...(session?.role !== undefined ? { role: session.role } : {}),
    ...(session?.focus !== undefined ? { focus: structuredClone(session.focus) } : {}),
    ...(binding.profile !== undefined ? { profile: binding.profile } : {}),
  };
}

/** TE-0793: the {workspace, apps, locked} payload hello/start/focus share. */
export interface SessionFocusInput {
  workspace?: string;
  apps?: string[];
  locked?: boolean;
  /** TE-0795: clear removes the pinned focus — unlocked sessions only */
  clear?: boolean;
}

/**
 * TE-0795: one session_focus event per agent-driven change, logged on the
 * workspace the focus names (or the one the session sits in). Fire and
 * forget — a logging failure never breaks the focus call.
 */
function logAgentFocusEvent(
  ctx: DaemonCtx,
  session: Session,
  note: string,
  data: Record<string, unknown>,
): void {
  try {
    const name = session.focus?.workspace ?? session.workspace;
    let wsr: WorkspaceRuntime | undefined;
    if (name) {
      wsr = workspaceByName(ctx, name);
    }
    wsr ??= ctx.workspaces.values().next().value;
    if (!wsr) return;
    void wsr.store
      .logEvent({
        ts: wsr.store.clock.iso(),
        actor: session.id,
        session: session.id,
        action: "session_focus",
        note,
        data,
      })
      .then(async (ev) => {
        wsr.store.onEvent?.(ev);
        await wsr.store.commitPlanFiles(
          [join("events", wsr.store.machine, eventFileName(ev.ts))],
          `te: session focus ${session.id} by ${session.id}`,
        );
      })
      .catch(() => {});
  } catch {
    /* event logging never breaks the call */
  }
}

/**
 * TE-0793: pin or change the session's focus — shared by the MCP `focus`
 * tool, POST /agent/focus and the hello/start {focus} argument. A locked
 * focus refuses every agent change (the human unlocks it, TE-0795); the
 * workspace must be registered. `clear` removes an unlocked focus. On
 * success the reply names the stored focus.
 */
export function applySessionFocus(
  binding: AgentBinding,
  ctx: DaemonCtx,
  focus: SessionFocusInput,
): ToolResult {
  const session = binding.session;
  if (!session) return errText("NO_SESSION", "call hello first");
  if (session.focus?.locked) {
    return errText(
      "FORBIDDEN",
      `focus is locked (${session.focus.workspace}${session.focus.apps.length ? ` / ${session.focus.apps.join(", ")}` : ""}) — ask the human to change it`,
    );
  }
  if (focus.clear) {
    const had = session.focus;
    if (!had) return okText("no focus to clear");
    delete session.focus;
    logAgentFocusEvent(ctx, session, `${session.id} focus cleared (was ${had.workspace})`, {
      session: session.id,
      cleared: true,
      was: { workspace: had.workspace, apps: had.apps, locked: had.locked === true },
    });
    return okText("focus cleared");
  }
  const name = (focus.workspace ?? "").trim();
  if (!name) return errText("USAGE", "focus needs {workspace} or {clear: true}");
  const wsr = workspaceByName(ctx, name);
  if (!wsr) return errText("NOT_FOUND", `workspace '${name}' not registered`);
  const apps = (focus.apps ?? []).map((a) => String(a).trim()).filter(Boolean);
  ctx.sessions.setFocus(
    session.id,
    { workspace: wsr.ws.name, apps, locked: focus.locked },
    session.id,
  );
  logAgentFocusEvent(
    ctx,
    session,
    `${session.id} focus → ${wsr.ws.name}${apps.length ? ` / ${apps.join(", ")}` : ""}${focus.locked ? " (locked)" : ""}`,
    {
      session: session.id,
      workspace: wsr.ws.name,
      apps,
      locked: focus.locked === true,
    },
  );
  return okText(
    `focus ${wsr.ws.name}${apps.length ? ` / ${apps.join(", ")}` : ""}${focus.locked ? " — locked" : ""}`,
  );
}

export { pickWorkspace };

/* --- Pending mail on every reply (TE-0286 / PHASE-52 T2) ------------------- */

/**
 * TE-0286 (T2): the block an agent reply opens with while the session has
 * waiting mail — one line per message, identical over HTTP and MCP.
 */
export function mailBlockText(msgs: Message[]): string {
  return msgs
    .map(
      (m) =>
        `MESSAGE FROM THE HUMAN (${m.id}, ${m.priority}): ${m.text} — answer with ack ${m.id} {reply}`,
    )
    .join("\n");
}

/** First lines a caller may parse at position 0 — the block goes under them. */
const MAIL_BLOCK_YIELDS_TO = /^(token |session |pid |ERROR [A-Z_]+:)/;

/**
 * The mail block opens the reply — unless line 1 is a token or a status line
 * a caller parses at position 0 (token, session, pid, ERROR), then the block
 * sits directly under that line.
 */
export function withMailBlock(text: string, block: string): string {
  if (!block) return text;
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  if (!MAIL_BLOCK_YIELDS_TO.test(first)) return `${block}\n${text}`;
  return nl === -1 ? `${first}\n${block}` : `${first}\n${block}\n${text.slice(nl + 1)}`;
}

/**
 * Deliver the binding session's queued mail (via=reply) and return it
 * formatted as the reply block. Best-effort: no session, no resolved
 * workspace or a delivery failure yields an empty block — a mail problem
 * never breaks the reply itself.
 */
export async function pendingMailBlock(
  binding: AgentBinding,
  ctx: DaemonCtx,
): Promise<string> {
  try {
    if (!binding.session) return "";
    const wsr = pickWorkspace(binding, ctx);
    if ("content" in wsr) return "";
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    return mailBlockText(await ops.mail(binding.session, "reply"));
  } catch {
    return "";
  }
}

/** Merge the block into a tool result — inside the first text content. */
function toolResultWithMailBlock(r: ToolResult, block: string): ToolResult {
  if (!block) return r;
  const i = r.content.findIndex((c) => c.type === "text");
  if (i === -1) return { ...r, content: [{ type: "text", text: block }, ...r.content] };
  const content = [...r.content];
  content[i] = { ...content[i], text: withMailBlock(content[i].text, block) };
  return { ...r, content };
}

/** One JSON-RPC message or a batch — the profile gate reads only the first. */
type RpcBody = { method?: string; params?: { name?: unknown }; id?: unknown } | unknown[] | undefined;

/**
 * TE-0352: twin tools merged into one — the old name stays callable for one
 * version as a hidden alias (callable on every profile, filtered out of
 * tools/list). name → the call that replaces it, as the note prints it.
 */
export const TOOL_ALIASES: Record<string, string> = {
  hello: 'start — one setup call (hello + claim + brief)',
  next: `start {pick:true} — or query {status:"${READY_STATUS}"} for a look`,
  claim: 'start {item:"<id>"}',
  bounce: 'review {verdict:"issues"}',
  rescope: 'edit {reason, touches?, add_acceptance?}',
  tell: 'mail {action:"send"}',
  ack: 'mail {action:"ack"}',
  detach: 'attach {remove:true}',
  withdraw: 'release — the item status picks release or withdraw',
};

/** The line an alias call appends to its reply — names the replacing call. */
export const aliasNoteLine = (name: string): string =>
  `note: '${name}' is an alias kept for one version — use ${TOOL_ALIASES[name]}`;

/**
 * Wrap a tool handler so its reply ends with the alias note — appended inside
 * the first text content, on errors too (a refused old call still names its
 * replacement).
 */
export function withAliasNote<A, E>(
  name: string,
  handler: (args: A, extra: E) => Promise<ToolResult> | ToolResult,
): (args: A, extra: E) => Promise<ToolResult> {
  return async (args, extra) => {
    const r = await handler(args, extra);
    const note = aliasNoteLine(name);
    const i = r.content.findIndex((c) => c.type === "text");
    if (i === -1) return { ...r, content: [{ type: "text", text: note }, ...r.content] };
    const content = [...r.content];
    content[i] = { ...content[i], text: `${content[i].text}\n${note}` };
    return { ...r, content };
  };
}

/**
 * TE-0352: drop $schema and additionalProperties from a tool-list entry —
 * clients never validate against these keys, so they are pure payload cost.
 */
function stripSchemaKeys(v: unknown): void {
  if (Array.isArray(v)) {
    for (const e of v) stripSchemaKeys(e);
    return;
  }
  if (typeof v !== "object" || v === null) return;
  const o = v as Record<string, unknown>;
  delete o.$schema;
  delete o.additionalProperties;
  for (const e of Object.values(o)) stripSchemaKeys(e);
}

export function registerMcpRoutes(app: FastifyInstance, deps: McpDeps): void {
  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    handler: async (req: FastifyRequest, reply: FastifyReply) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      let entry = sessionId ? sessions.get(sessionId) : undefined;
      const rpc = req.body as RpcBody;
      const agentToken = agentTokenOf(req);

      // TE-0592: an agent session token on a human-seat connection poisons
      // it — the human tools refuse from then on. TE-0004: on an agent
      // connection the same token borrows the session it names — resolved
      // on every request so a post-restart rebind is picked up.
      if (entry) resolveBorrowedSession(entry.binding, deps.ctx, agentToken);

      if (entry?.hiddenTools.size && rpc && !Array.isArray(rpc) && rpc.method === "tools/call") {
        // TE-0315: a tool this profile hides answers with the profiles that
        // have it — never the SDK's bare "Tool X disabled". (A batched call
        // goes through; the SDK error still surfaces, just unnamed.)
        const name = rpc.params?.name;
        if (typeof name === "string" && entry.hiddenTools.has(name)) {
          reply.hijack();
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (entry.transport.sessionId) headers["mcp-session-id"] = entry.transport.sessionId;
          reply.raw.writeHead(200, headers);
          reply.raw.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              result: errText(
                "NOT_IN_PROFILE",
                `tool '${name}' is not in profile '${entry.profile}' — profiles that have it: ${profilesHaving(name).join(", ")} — set one in the IDE's mcpServers config: ${profileConfigLine(name)}`,
              ),
            }),
          );
          return;
        }
      }

      if (!entry) {
        // new connection: only an initialize request may open a session
        const raw = (req.query as { profile?: unknown }).profile;
        let wanted = typeof raw === "string" ? raw.toLowerCase() : undefined;
        if (wanted !== undefined && !isMcpProfile(wanted)) {
          return reply.code(400).type("application/json").send({
            error: `ERROR USAGE: unknown profile '${raw}' — have: ${MCP_PROFILE_NAMES.join(", ")}`,
          });
        }
        // TE-0353: no ?profile= — the workspace's mcp_default_profile picks
        // the set (core unless every workspace opts out to full).
        wanted ??= defaultProfile(deps.ctx);
        const profile = wanted !== "full" ? (wanted as McpRole) : undefined;
        const { server, binding, hiddenTools } = createMcpServer(deps, profile);
        binding.clientPid = clientPidOf(req);
        resolveBorrowedSession(binding, deps.ctx, agentToken);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
        });
        // TE-0358: count the tools/list reply the connection got — it is
        // served before hello, so it buffers on the binding until a
        // session exists to charge it to.
        const rawSend = transport.send.bind(transport);
        transport.send = (async (msg: unknown, opts?: unknown) => {
          try {
            const result = (msg as { result?: { tools?: unknown[] } }).result;
            if (result && Array.isArray(result.tools)) {
              // TE-0352: hidden aliases stay callable but leave the list;
              // $schema and additionalProperties are dead weight the SDK
              // does not need on the wire.
              result.tools = result.tools.filter(
                (t) => !TOOL_ALIASES[(t as { name?: string }).name ?? ""],
              );
              for (const t of result.tools) stripSchemaKeys(t);
              const chars = JSON.stringify(msg).length;
              if (binding.session) deps.ctx.sessions.recordProtocolToolsList(binding.session.id, chars);
              else (binding.protocolPending ??= new ProtocolMeter()).recordToolsList(chars);
            }
          } catch {
            /* metering never breaks the wire */
          }
          return rawSend(msg as never, opts as never);
        }) as typeof transport.send;
        // transport.onclose belongs to the connected protocol, and McpServer
        // wraps the inner Protocol — hook THAT one's onclose
        server.server.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
          // TE-0004: a borrowed session (agent token or process ancestry)
          // outlives this connection — it ends on bye, agent exit or
          // dispatch stop, never on an MCP transport close. Two profile
          // connections of one agent share it.
          if (binding.session && !binding.borrowedSession) {
            const sess = binding.session;
            // TE-0358: the meter's last flush — the counts land on the
            // item the session still held (best-effort, like HTTP bye)
            const wsr =
              binding.wsr ??
              (deps.ctx.workspaces.size === 1 ? deps.ctx.workspaces.values().next().value : undefined);
            if (wsr) {
              void new WorkspaceOps(wsr, deps.ctx.sessions, wsr.links, deps.ctx.home)
                .protocolBye(sess)
                .catch(() => {});
            }
            deps.ctx.sessions.disconnect(sess.id);
          }
        };
        await server.connect(transport);
        entry = { transport, server, hiddenTools, profile, binding };
        // session id is assigned when the transport processes the initialize
        reply.hijack();
        await transport.handleRequest(req.raw, reply.raw, req.body);
        if (transport.sessionId) sessions.set(transport.sessionId, entry);
        return;
      }
      reply.hijack();
      await entry.transport.handleRequest(req.raw, reply.raw, req.body);
    },
  });
}
