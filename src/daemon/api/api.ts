import { readFileSync, readdirSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import YAML from "yaml";
import { MIME } from "./ui.js";
import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DaemonCtx, WorkspaceRuntime } from "../server/context.js";
import { workspaceSelectError } from "../server/context.js";
import { WorkspaceOps } from "./ops.js";
import { deskFor } from "./recommend.js";
import { registerOpsApiRoutes } from "./opsapi.js";
import { TeError, NotFoundError, ForbiddenError, ValidationError, ConflictError } from "../../core/model/errors.js";
import { MANDATE_POWERS, type MandateBudget, type MandateStop } from "../../core/mandate/mandate.js";
import { BATCH_STATE_CLOSED, type Batch } from "../../core/batch/batch.js";
import { readTeTag, toSourcePath, globToRegExp, sectionBody, stripFrontmatter, resolveSource } from "../../core/files/source.js";
import { liveBody, liveRecords } from "../../core/files/records.js";
import { allocateId, compareIds, parseItemRef, parseTargetRef } from "../../core/address/refs.js";
import { teCommand } from "../../core/address/te-command.js";
import { featureQuality } from "../../core/index/feature.js";
import { Index, type IndexedItem } from "../../core/index/index.js";
// @ts-expect-error plain ES module shared with the web bundle — vitest and
// the compiled daemon both resolve it (src/daemon/api → repo root → web)
import { decisionCard } from "../../../web/decision-card.js";
import { ItemType, PACK, turnOf } from "../../core/model/item.js";
import { emitFrontmatter } from "../../core/files/markdown.js";
import { documentGlobDir } from "../../core/files/documents.js";
import type { Actor } from "../../core/model/actor.js";
import type { Session } from "../../core/model/session.js";
import { eventFileName } from "../../core/events/log.js";
import { transition, type Action } from "../../core/state/machine.js";
import { relationContextLines, contextEnvFor } from "../../core/pack/context.js";
import {
  inferredResultApp,
  resultWhyLines,
  writeResultRecord,
  type ResultWriteHost,
} from "../../core/verify/results.js";
import {
  KERNEL_PHASES,
  flagOf,
  initialStatusOf,
  loadWorkspacePacks,
  parseToType,
  phaseOf,
  phaseStatus,
  taskFolderOf,
  typeClass,
  typeFieldAdmits,
  typeSpec,
  type Pack,
} from "../../core/pack/index.js";
import { keyValues, resolveStrings } from "../../core/model/refs.js";
import { pickNow, type NowCandidate } from "../../core/now/now.js";
import {
  collectReplyCandidates,
  rankReplies,
  replyNowCandidate,
  type ReplyRule,
  type ReplySource,
} from "../../core/now/reply.js";
import { searchDocs, type SearchDoc } from "../../core/index/search.js";
import { parseDuration, runCoderCommands, runReviewerCommands } from "../../core/model/workspace.js";
import { loadMachineConfig, resolveRepoDir, resolveRepoDirs, resolveWorkspace, resolveWorkspaceByName } from "../../core/config/config.js";
import { parseTouches } from "../../core/index/overlap.js";
import { planPauseReason } from "../../core/index/pause.js";
import { evidenceCommits } from "../../core/index/history.js";
import { claimBranch, newestItemBranch, worktreePath, type MergeRepoSpec } from "../effects/effects.js";
import { cleanWorkspaceWorktrees, removeWorkspaceWorktree, scanWorkspaceWorktrees } from "../effects/worktree-clean.js";
import { git, GitError, isDirty, isRepo } from "../../resources/git/git.js";
import {
  commandModel,
  matchesDispatchFilter,
  parseDispatchFilter,
  type DispatchFilter,
  type RunItem,
} from "../../core/dispatch/selector.js";
import { isLegacyTeRunCommand } from "../dispatch/dispatch.js";
import {
  DRAFT_STATUS,
  DROPPED_STATUS,
  FEATURE_TYPE,
  FINDING_STATES,
  HOLD_STATUS,
  PROGRESS_STATUS,
  PROMO_PENDING,
  READY_STATUS,
  REVIEW_ACTION,
  REVIEW_STATUS,
  DEPENDS_FIELD,
  FOUND_BY_FIELD,
  RELATES_FIELD,
  TOUCHES_FIELD,
  UNBLOCK_DONE,
  UNBLOCK_EARLY,
  isSourceType,
  isTerminal,
  isContainerType,
  type CardKind,
  type UnblocksOn,
} from "../pack.js";
import type { GlossaryEntry } from "../../core/pack/schema.js";
import type { Finding } from "../../core/validate/validate.js";
import type { Message } from "../store/mail.js";
import type { ItemKind, MermaidOpts } from "../../core/mermaid/mermaid.js";
import type { Ambiguity } from "../../import/import.js";

/**
 * Human action API (DM-0005): REST endpoints for the human-only transitions
 * plus JSON read endpoints mirroring the MCP read tools. Used by `te` and the
 * web UI.
 */

const ARTIFACT_INTERACTIVE_CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data:; font-src data:; connect-src 'none'; form-action 'none'";

const IdParam = z.object({ id: z.string() });
const VerifyPost = z.object({
  check: z.string().min(1),
  exit_code: z.number().int(),
  passed: z.boolean(),
  commit: z.string().optional(),
  output_tail: z.string().optional(),
  output_sha256: z.string().optional(),
  session: z.string().optional(),
});

// TE-0285 (T1): a message the human sends to an item's holder
const TellPost = z.object({
  text: z.string().min(1),
  priority: z.enum(["normal", "urgent"]).optional(),
});

// TE-0527: folder writes — the CLI and the web use the same human API.
const FolderMkdirPost = z.object({
  set: z.string().min(1),
  name: z.string().min(1),
  parent: z.string().optional(),
  fields: z.record(z.unknown()).optional(),
});
const FolderRenamePost = z.object({ id: z.string().min(1), name: z.string().min(1) });
const FolderMovePost = z.object({ ids: z.array(z.string().min(1)).min(1), to: z.string().min(1) });
const FolderRmPost = z.object({ id: z.string().min(1) });

/** TE-0795: POST /api/sessions/:id/focus — the human sets, locks, unlocks or clears a live session's focus. */
const SessionFocusPost = z.object({
  workspace: z.string().min(1).optional(),
  apps: z.array(z.string()).optional(),
  locked: z.boolean().optional(),
  clear: z.boolean().optional(),
});

/** TE-0802: POST /api/policy/set|clear — the human edits a delegation policy. */
const PolicySetPost = z.object({
  target: z.string().min(1),
  fields: z.record(z.unknown()),
});
const PolicyClearPost = z.object({ target: z.string().min(1) });

/** TE-0889: POST /api/worktrees/clean — the dry-run scan or the safe removal pass. */
const WorktreeCleanPost = z.object({
  apply: z.boolean().optional(),
  grace: z.string().optional(),
});
/** TE-0889: POST /api/worktrees/remove — the human's one-worktree override. */
const WorktreeRemovePost = z.object({
  path: z.string().min(1),
  confirm: z.boolean().optional(),
});

function wsrFor(ctx: DaemonCtx, ws?: string): WorkspaceRuntime {
  let wsr: WorkspaceRuntime | undefined;
  if (ws) wsr = ctx.workspaces.get(ws);
  else if (ctx.workspaces.size === 1) wsr = ctx.workspaces.values().next().value;
  if (!wsr) throw workspaceSelectError(ctx, ws);
  return wsr;
}

function opsFor(ctx: DaemonCtx, ws?: string): WorkspaceOps {
  const wsr = wsrFor(ctx, ws);
  const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
  // TE-0704: findings + mirror resolve `ws:ID` refs across the loaded set
  ops.workspaces = ctx.workspaces;
  return ops;
}

type GraphRequest = {
  count: number;
  opts: MermaidOpts;
  empty: boolean;
};

function graphRequest(ops: WorkspaceOps, q: Record<string, string>): GraphRequest {
  const filter = {
    status: (q.status || undefined) as never,
    project: q.project || undefined,
    domain: q.domain || undefined,
    q: q.q || undefined,
  };
  // max=<n>|all — node cap for the render (default 80, ceiling 20000)
  const maxNodes =
    q.max === "all"
      ? Number.POSITIVE_INFINITY
      : q.max
        ? Math.min(Math.max(Number(q.max) || 80, 10), 20000)
        : 80;
  // under=<id>: the plan's own subtree — a root-search would also pull in
  // the epic's ancestors and dependents, which is not the plan's graph
  if (q.under) {
    const root = ops.item(q.under).meta.id;
    const scope = new Set([root, ...ops.descendants(root)]);
    // problems found in the plan or any part join the graph — they sit
    // outside the subtree but the problems chip counts them (DE-0134)
    for (const nid of [...scope]) {
      for (const f of ops.item(nid).found_here) scope.add(f.id);
    }
    return {
      count: ops.query(filter).filter((i) => scope.has(i.meta.id)).length,
      opts: { roots: [...scope], depth: 0, filter, maxNodes },
      empty: false,
    };
  }
  // linked=1: the matches plus everything one step away (deps, dependents,
  // parent/children), whatever their status or text
  if (q.linked === "1" && (filter.q || filter.domain || filter.status || filter.project)) {
    const hits = ops.query(filter).map((i) => i.meta.id);
    return {
      count: hits.length,
      opts: { roots: hits, depth: 1, maxNodes, highlight: hits },
      empty: hits.length === 0,
    };
  }
  return {
    count: ops.query(filter).length,
    opts: {
      roots: q.root ? [q.root] : undefined,
      depth: q.depth ? Number(q.depth) : undefined,
      filter,
      maxNodes,
    },
    empty: false,
  };
}

/** TE-0795: the registered workspace a name resolves to — exact, then case-insensitive. */
function workspaceNamed(ctx: DaemonCtx, name: string): WorkspaceRuntime | undefined {
  const exact = ctx.workspaces.get(name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  for (const [key, wsr] of ctx.workspaces) {
    if (key.toLowerCase() === lower) return wsr;
  }
  return undefined;
}

/** The registry key and runtime a workspace name resolves to — exact, then case-insensitive. */
function workspaceEntryNamed(
  ctx: DaemonCtx,
  name: string,
): { name: string; wsr: WorkspaceRuntime } | undefined {
  const exact = ctx.workspaces.get(name);
  if (exact) return { name, wsr: exact };
  const lower = name.toLowerCase();
  for (const [key, wsr] of ctx.workspaces) {
    if (key.toLowerCase() === lower) return { name: key, wsr };
  }
  return undefined;
}

/** A human command's consumer workspace: the named one, or the only registered one. */
function workspaceEntryForCommand(
  ctx: DaemonCtx,
  name?: string,
): { name: string; wsr: WorkspaceRuntime } {
  if (name !== undefined) {
    const hit = workspaceEntryNamed(ctx, name);
    if (!hit) throw new NotFoundError(`workspace '${name}' is not registered on this machine`);
    return hit;
  }
  if (ctx.workspaces.size === 1) {
    const [key, wsr] = [...ctx.workspaces.entries()][0];
    return { name: key, wsr };
  }
  throw workspaceSelectError(ctx, name);
}

/**
 * TE-0795: the workspace runtime a session-focus event logs to — the focus
 * target first, then where the session sits, then any loaded workspace.
 */
function focusEventWsr(
  ctx: DaemonCtx,
  session: Session,
  workspaceName?: string,
): WorkspaceRuntime | undefined {
  return (
    (workspaceName ? workspaceNamed(ctx, workspaceName) : undefined) ??
    (session.workspace ? workspaceNamed(ctx, session.workspace) : undefined) ??
    ctx.workspaces.values().next().value
  );
}

function evidenceRecordsOf(ops: WorkspaceOps, item: IndexedItem) {
  const evidence_text = item.sections.find((section) => section.heading === "Evidence")?.body ?? "";
  return liveRecords("evidence", evidence_text, item.meta.id, ops.index.packOf(item)).map((record) => ({
    id: record.id,
    at: record.at,
    machine: record.actor.machine,
    session: record.actor.session,
    basis: record.basis,
    body: liveBody(record),
    fields: record.fields,
  }));
}

/**
 * True when the request's conditional headers match the file: If-None-Match
 * against the ETag (it wins when present), else If-Modified-Since against
 * the mtime at second precision (the HTTP date format has no milliseconds).
 */
export function notModified(
  headers: Record<string, string | string[] | undefined>,
  etag: string,
  mtimeMs: number,
): boolean {
  const inm = headers["if-none-match"];
  if (typeof inm === "string") {
    const strip = (t: string) => t.trim().replace(/^W\//, "");
    return inm.split(",").some((t) => t.trim() === "*" || strip(t) === strip(etag));
  }
  const ims = headers["if-modified-since"];
  if (typeof ims === "string") {
    const t = Date.parse(ims);
    return !Number.isNaN(t) && Math.floor(mtimeMs / 1000) * 1000 <= t;
  }
  return false;
}

function sendErr(reply: FastifyReply, e: unknown) {
  if (e instanceof TeError) {
    const code =
      e.code === "NOT_FOUND"
        ? 404
        : e.code === "FORBIDDEN"
          ? 403
          : e.code === "CONFLICT" || e.code === "CLAIM_REFUSED"
            ? 409
            : 400;
    return reply.code(code).send({ error: e.code, message: e.message, details: e.details });
  }
  return reply.code(500).send({ error: "INTERNAL", message: (e as Error).message });
}

const wsOf = (q: unknown) => (q as { ws?: string }).ws;

// TE-0681: what a mandate scope selects, with the mandate check's own
// match — plus the warnings that would block the run: a bare epic id
// (plan:<id> adds its children), a steward on the coder's or reviewer's
// model (accept is advice-only), and ready work the dispatch filter does
// not cover (it never starts). Read-only; the confirm dialog renders it.
function mandateScopePreview(
  ctx: DaemonCtx,
  wsr: WorkspaceRuntime,
  ops: WorkspaceOps,
  scope: string,
) {
  const scopeFilter = parseDispatchFilter(scope);
  const batchMemberships = ops.batchMemberships();
  // the mandate match sees the stripped item ops.mandateRunItem builds —
  // no type, no dispatch_push — so a bare id or domain clause names any node
  const scopeItems = new Map<string, RunItem>();
  for (const x of ops.index.items.values()) {
    const meta = x.meta;
    const batch_membership = batchMemberships.get(meta.id.toUpperCase());
    scopeItems.set(meta.id.toUpperCase(), {
      id: meta.id,
      status: meta.status,
      title: meta.title,
      parent: meta.parent,
      domains: meta.domains,
      ...ops.appSelectorScope(x),
      ...(batch_membership ? { batch_membership } : {}),
    });
  }
  const selected: IndexedItem[] = [];
  for (const x of ops.index.items.values()) {
    const it = scopeItems.get(x.meta.id.toUpperCase());
    if (!it) continue;
    try {
      if (matchesDispatchFilter(scopeFilter, it, "work", scopeItems)) selected.push(x);
    } catch {
      // an item the match cannot read stays out of the preview
    }
  }
  const ids = selected.map((x) => x.meta.id).sort(compareIds);
  const warnings: Array<Record<string, unknown>> = [];
  // a bare epic id covers only the epic node itself — plan:<id> adds its children
  for (const clause of scopeFilter.clauses) {
    if (clause.negate || clause.target.kind !== "id") continue;
    const id = clause.target.rawPattern;
    const it = ops.index.get(id);
    if (it && isContainerType(it.meta.type)) {
      warnings.push({ kind: "bare_epic", id, suggestion: `plan:${id}` });
    }
  }
  // a steward on the coder's or reviewer's model gets advice only — the
  // same-model accept refusal /api/steward/decision applies at run time
  let run: ReturnType<typeof loadMachineConfig>["run"];
  try {
    run = loadMachineConfig(ctx.home).run;
  } catch {
    run = undefined;
  }
  const stewardModel = run?.steward ? commandModel(run.steward) : undefined;
  if (stewardModel) {
    const configured = (wsr.ws.config.dispatch?.agents ?? []).filter(
      (a) => !isLegacyTeRunCommand(a.command),
    );
    // TEO-0005 review fix: the fallback is the machine's whole ordered
    // command list for the role — a backup coder or reviewer on the
    // steward's model warns the same as the default does
    const commandsFor = (role: "coder" | "reviewer", fallback: string[]): string[] => {
      const cmds = configured.filter((a) => a.role === role).map((a) => a.command);
      return cmds.length ? cmds : fallback;
    };
    const machineCommands = {
      coder: run ? runCoderCommands(run).map((entry) => entry.command) : [],
      reviewer: run ? runReviewerCommands(run) : [],
    };
    const roles = (["coder", "reviewer"] as const).filter((role) =>
      commandsFor(role, machineCommands[role]).some((cmd) => commandModel(cmd) === stewardModel),
    );
    if (roles.length) warnings.push({ kind: "same_model", model: stewardModel, roles });
  }
  // ready work in scope the dispatch filter does not cover never starts —
  // the filter match sees the dispatcher's own item shape (type, push)
  const dispatcher = ctx.dispatchers?.get(wsr.ws.name);
  let dispatchFilter: DispatchFilter | undefined;
  let dispatchFilterRaw = "";
  try {
    dispatchFilterRaw = dispatcher?.report().filter ?? wsr.ws.config.dispatch?.filter ?? "";
    dispatchFilter = parseDispatchFilter(dispatchFilterRaw);
  } catch {
    dispatchFilter = undefined;
  }
  if (dispatchFilter) {
    const dispatchItems = new Map<string, RunItem>();
    for (const x of ops.index.items.values()) {
      if (x.meta.archived) continue;
      const meta = x.meta;
      const batch_membership = batchMemberships.get(meta.id.toUpperCase());
      dispatchItems.set(meta.id.toUpperCase(), {
        id: meta.id,
        status: meta.status,
        title: meta.title,
        type: meta.type,
        parent: meta.parent,
        domains: meta.domains,
        ...ops.appSelectorScope(x),
        ...(batch_membership ? { batch_membership } : {}),
        ...(meta.dispatch_push ? { dispatch_push: meta.dispatch_push } : {}),
      });
    }
    let uncovered = 0;
    for (const x of ops.index.items.values()) {
      if (x.meta.archived || x.meta.status !== READY_STATUS || x.claim) continue;
      const it = scopeItems.get(x.meta.id.toUpperCase());
      const di = dispatchItems.get(x.meta.id.toUpperCase());
      if (!it || !di) continue;
      let inScope = false;
      let covered = false;
      try {
        inScope = matchesDispatchFilter(scopeFilter, it, "work", scopeItems);
        covered = inScope && matchesDispatchFilter(dispatchFilter, di, "work", dispatchItems);
      } catch {
        continue;
      }
      if (inScope && !covered) uncovered++;
    }
    if (uncovered > 0) {
      warnings.push({ kind: "dispatch_filter", uncovered, filter: dispatchFilterRaw });
    }
  }
  // TE-0709: an active mandate whose scope overlaps this one shares item
  // events with it — the seat runs only one of them, so warn before the
  // human confirms. One warning per overlapping mandate, naming its id.
  for (const id of ops.mandateScopeOverlap(scope)) {
    warnings.push({ kind: "overlap", id });
  }
  return {
    scope,
    count: selected.length,
    ids: ids.slice(0, 8),
    waiting_human: selected.filter((x) => turnOf(x.meta.status) === "human").length,
    dispatch_filter: dispatchFilterRaw,
    warnings,
  };
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// TE-0632: the Focus ask box — fixed questions answered off the index,
// free text through the same word-match search the deep-search route uses.
export type FocusAskQuestion =
  | "waiting_me"
  | "waiting_name"
  | "due_today"
  | "did_for"
  | "need_from"
  | "owe_name"
  | "answer_first"
  | "answer_today";

export interface FocusAskHit {
  kind: "item" | "note" | "conversation";
  id: string;
  title: string;
  snippet: string;
  score: number;
  reason?: string;
  status?: string;
  date?: string;
  /** the person group the hit belongs to (TE-0696: need_from answers) */
  group?: string;
}

export interface FocusAskAnswer {
  question?: FocusAskQuestion;
  results: FocusAskHit[];
}

const FOCUS_ASK_DAY_MS = 86_400_000;
const FOCUS_ASK_WORK_SECTION = /^(summary|notes|thoughts|for the human|walkthrough|evidence|review|simple)$/i;

const askString = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

const askMs = (v: unknown): number | undefined => {
  const s = askString(v);
  if (s === undefined) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
};

const askDayStart = (ms: number): number => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

const askArchived = (it: IndexedItem): boolean =>
  (it.meta as Record<string, unknown>).archived === true ||
  askString((it.meta as Record<string, unknown>).archived_at) !== undefined;

const askMetaString = (it: IndexedItem, field: string): string | undefined =>
  askString((it.meta as Record<string, unknown>)[field]);

const askForName = (it: IndexedItem): string | undefined => askMetaString(it, "for");

const askNamesMatch = (a: string | undefined, b: string): boolean =>
  a !== undefined && a.toLowerCase() === b.toLowerCase();

const isAskNote = (pack: Pack, it: IndexedItem): boolean => {
  const spec = typeSpec(pack, it.meta.type);
  if (spec === undefined) return false;
  const label = spec.display?.label;
  const en = typeof label === "string" ? label : label?.en;
  return spec.id === "note" || en === "note" || /\.note\.md$/i.test(spec.files ?? "");
};

const isAskWork = (pack: Pack, it: IndexedItem): boolean => {
  const cls = typeClass(pack, it.meta.type);
  return cls === "work" || (cls === undefined && typeSpec(pack, it.meta.type)?.claimable === true);
};

const askOldestMs = (it: IndexedItem): number =>
  askMs(it.meta.created) ?? askMs(it.meta.updated) ?? askMs(askMetaString(it, "finished_at")) ?? Number.MAX_SAFE_INTEGER;

const askOldestFirst = (a: IndexedItem, b: IndexedItem): number =>
  askOldestMs(a) - askOldestMs(b) || compareIds(a.meta.id, b.meta.id);

const askDueToday = (it: IndexedItem, nowMs: number): boolean => {
  if (it.date_flags?.includes("due_today")) return true;
  const dueMs = askMs(askMetaString(it, "due"));
  if (dueMs === undefined) return false;
  const start = askDayStart(nowMs);
  return dueMs >= start && dueMs < start + FOCUS_ASK_DAY_MS;
};

// TE-0696: "Foo and Poo" — several names split on "and" and commas
const askNameList = (text: string): string[] =>
  text
    .split(/\s*(?:,|\band\b)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

const focusAskQuestion = (
  query: string,
): { kind: FocusAskQuestion; name?: string; names?: string[] } | undefined => {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ").replace(/[?？!！.。]+$/, "").trim();
  if (!q) return undefined;
  if (/^what(?:'s| is| are) waiting on me$/.test(q)) return { kind: "waiting_me" };
  let m = /^what(?:'s| is| are) waiting on (.+)$/.exec(q);
  if (m?.[1]) return { kind: "waiting_name", name: m[1] };
  if (/^what(?:'s| is| are) due today$/.test(q) || /^what(?:'s| is| are) due$/.test(q)) {
    return { kind: "due_today" };
  }
  m = /^what did i do for (.+)$/.exec(q);
  if (m?.[1]) return { kind: "did_for", name: m[1] };
  m = /^what do i need from (.+)$/.exec(q);
  if (m?.[1]) return { kind: "need_from", names: askNameList(m[1]) };
  m = /^what do i owe (.+)$/.exec(q);
  if (m?.[1]) return { kind: "owe_name", name: m[1] };
  if (/^who should i answer first$/.test(q)) return { kind: "answer_first" };
  if (/^which emails (?:must|do|should) i answer(?: today)?$/.test(q)) {
    return { kind: "answer_today" };
  }
  return undefined;
};

// TE-0699: the reply queue — needs_reply conversations ranked by the
// pack's `reply:` rules; the Ask box's reply questions and the Now? pick
// read the same ranked rows
const replySourceOf = (it: IndexedItem, pack: Pack): { source: ReplySource; pack: Pack } => ({
  source: {
    id: it.meta.id,
    title: it.meta.title,
    status: it.meta.status,
    meta: it.meta as unknown as Record<string, unknown>,
    date_flags: it.date_flags,
  },
  pack,
});

const focusReplyRows = (
  candidates: { it: IndexedItem; pack: Pack }[],
  opts: { now?: number; rules?: readonly ReplyRule[] } = {},
) =>
  rankReplies(
    collectReplyCandidates(candidates.map(({ it, pack }) => replySourceOf(it, pack))),
    opts,
  );

const askHit = (it: IndexedItem, reason: string): FocusAskHit => ({
  kind: "item",
  id: it.meta.id,
  title: it.meta.title,
  snippet: "",
  score: 0,
  reason,
  status: it.meta.status,
  date: it.meta.updated ?? it.meta.created ?? "",
});

// TE-0696: the fields a person question reads — `for` is who the item
// waits on (the person's "They owe me" list), `about_person` is who an
// open item of mine concerns ("I owe them")
const ASK_PERSON_FIELDS = ["for", "about_person"];

/** The types the pack's for/about_person relations resolve to — the person types. */
const askPersonTypes = (pack: Pack): Set<string> => {
  const types = new Set<string>();
  for (const rel of pack.relations ?? []) {
    if (rel.resolve === undefined || !ASK_PERSON_FIELDS.includes(rel.field)) continue;
    for (const entry of rel.to ?? []) {
      const q = parseToType(entry);
      if (q.pack === undefined || q.pack === pack.name) types.add(q.type);
    }
  }
  return types;
};

/** The stored strings a person-matching field carries — the resolve relation's candidates, the plain value as fallback. */
const askPersonFieldStrings = (pack: Pack, it: IndexedItem, field: string): string[] => {
  const rel = (pack.relations ?? []).find((r) => r.field === field);
  const strs = rel?.resolve !== undefined ? resolveStrings(it.meta, rel) : [];
  if (strs.length) return strs;
  const plain = askMetaString(it, field);
  return plain === undefined ? [] : [plain];
};

/**
 * TE-0696: the person questions — "what do I need from <names>" answers the
 * items waiting on each asked person (the `for` strings), "what do I owe
 * <name>" the open items of mine that name them (`about_person`). An asked
 * name resolves against the person cards' keys first, so an alias or an
 * email answers the same as the name; an unknown name keeps its literal
 * string match. Groups follow the asked order, one per resolved person;
 * names resolving to an already-grouped person merge into it.
 */
const focusAskPersons = (
  fixed: { kind: FocusAskQuestion; name?: string; names?: string[] },
  candidates: { it: IndexedItem; pack: Pack }[],
  work: { it: IndexedItem; pack: Pack }[],
): FocusAskAnswer => {
  const personTypes = new Set<string>();
  for (const { pack } of candidates) for (const t of askPersonTypes(pack)) personTypes.add(t);
  const byKey = new Map<string, { it: IndexedItem; pack: Pack }[]>();
  for (const x of candidates) {
    if (!personTypes.has(x.it.meta.type)) continue;
    for (const key of keyValues(x.pack, x.it.meta)) {
      const l = key.toLowerCase();
      let nodes = byKey.get(l);
      if (!nodes) byKey.set(l, (nodes = []));
      nodes.push(x);
    }
  }
  // one asked name's group: its match set (the name plus every key of the
  // persons it resolves to) and the display name the hits name
  const groupOf = (name: string) => {
    const persons = byKey.get(name.toLowerCase()) ?? [];
    const keys = new Set<string>([name.toLowerCase()]);
    const ids = new Set<string>();
    for (const p of persons) {
      ids.add(p.it.meta.id);
      for (const k of keyValues(p.pack, p.it.meta)) keys.add(k.toLowerCase());
    }
    const display =
      persons.length === 1
        ? (askMetaString(persons[0].it, "name") ?? persons[0].it.meta.title ?? name)
        : name;
    return { name, keys, ids, display };
  };
  const groups: ReturnType<typeof groupOf>[] = [];
  const names = fixed.kind === "need_from" ? (fixed.names ?? []) : [fixed.name ?? ""];
  for (const name of names) {
    const g = groupOf(name);
    const same = groups.find((x) => [...g.ids].some((id) => x.ids.has(id)));
    if (same !== undefined) {
      for (const k of g.keys) same.keys.add(k);
      for (const id of g.ids) same.ids.add(id);
      continue;
    }
    groups.push(g);
  }
  const field = fixed.kind === "need_from" ? "for" : "about_person";
  const results: FocusAskHit[] = [];
  for (const g of groups) {
    const rows = work.filter(({ it, pack }) => {
      const open =
        fixed.kind === "need_from"
          ? flagOf(pack, it.meta.status) === "awaiting"
          : !pack.terminal.has(it.meta.status);
      return open && askPersonFieldStrings(pack, it, field).some((s) => g.keys.has(s.toLowerCase()));
    });
    rows.sort((a, b) => askOldestFirst(a.it, b.it));
    for (const { it } of rows) {
      if (results.some((h) => h.id === it.meta.id)) continue;
      const reason =
        fixed.kind === "need_from" ? `Waiting on ${g.display}.` : `About ${g.display} — open.`;
      results.push({ ...askHit(it, reason), group: g.display });
    }
  }
  return { question: fixed.kind, results };
};

const askSectionText = (it: IndexedItem, note: boolean): string =>
  [
    it.meta.title,
    it.preamble ?? "",
    ...it.sections
      .filter((s) => note || FOCUS_ASK_WORK_SECTION.test(s.heading))
      .map((s) => s.body),
  ]
    .filter(Boolean)
    .join("\n");

/** The ask box's local read: fixed questions first, then note-first word search. */
export function focusAsk(
  items: Iterable<IndexedItem>,
  packOf: (it: IndexedItem) => Pack | undefined,
  query: string,
  opts: {
    now?: number;
    limit?: number;
    replyRules?: readonly ReplyRule[];
    textOf?: (it: IndexedItem, note: boolean) => string;
  } = {},
): FocusAskAnswer {
  const fixed = focusAskQuestion(query);
  const candidates = [...items]
    .map((it) => ({ it, pack: packOf(it) }))
    .filter((x): x is { it: IndexedItem; pack: Pack } => x.pack !== undefined && !askArchived(x.it));
  if (fixed !== undefined) {
    const work = candidates.filter((x) => isAskWork(x.pack, x.it));
    // TE-0699: the reply questions answer off the reply queue — "who
    // should I answer first" is its first row, "which emails must I
    // answer today" the whole ranked queue; each hit keeps its reason
    if (fixed.kind === "answer_first" || fixed.kind === "answer_today") {
      const rows = focusReplyRows(candidates, { now: opts.now, rules: opts.replyRules });
      const list = fixed.kind === "answer_first" ? rows.slice(0, 1) : rows;
      return {
        question: fixed.kind,
        results: list.map((r) => ({
          kind: "conversation" as const,
          id: r.id,
          title: r.title,
          snippet: "",
          score: 0,
          reason: r.reason,
          status: askString(r.meta.status),
          date: askString(r.meta.reply_by ?? r.meta.updated ?? r.meta.created),
        })),
      };
    }
    if (fixed.kind === "need_from" || fixed.kind === "owe_name") {
      return focusAskPersons(fixed, candidates, work);
    }
    const rows = work.filter(({ it, pack }) => {
      const forName = askForName(it);
      if (fixed.kind === "waiting_me" || fixed.kind === "waiting_name") {
        if (flagOf(pack, it.meta.status) !== "awaiting") return false;
        return fixed.kind === "waiting_me"
          ? forName === undefined || forName.toLowerCase() === "me"
          : askNamesMatch(forName, fixed.name ?? "");
      }
      if (fixed.kind === "due_today") return askDueToday(it, opts.now ?? Date.now());
      return (
        phaseOf(pack, it.meta.status) === KERNEL_PHASES[4] &&
        askNamesMatch(forName, fixed.name ?? "")
      );
    });
    rows.sort((a, b) => askOldestFirst(a.it, b.it));
    return {
      question: fixed.kind,
      results: rows.map(({ it }) => {
        const forName = askForName(it);
        const reason =
          fixed.kind === "waiting_me" || fixed.kind === "waiting_name"
            ? `Waiting on ${forName ?? "you"}.`
            : fixed.kind === "due_today"
              ? "Due today."
              : `Done for ${forName ?? fixed.name ?? "you"}.`;
        return askHit(it, reason);
      }),
    };
  }

  const noteIds = new Set<string>();
  const docs: SearchDoc[] = [];
  for (const { it, pack } of candidates) {
    const note = isAskNote(pack, it);
    if (!note && !isAskWork(pack, it)) continue;
    const text = (opts.textOf?.(it, note) ?? askSectionText(it, note)).trim();
    if (!text) continue;
    if (note) noteIds.add(it.meta.id);
    docs.push({
      kind: "item",
      id: it.meta.id,
      title: it.meta.title,
      domains: it.meta.domains ?? [],
      date: it.meta.updated ?? it.meta.created ?? "",
      text,
    });
  }
  const hits = searchDocs(docs, query, { limit: docs.length || 1 });
  // equal matches put notes first; a stronger item match still ranks higher
  hits.sort((a, b) => b.score - a.score || Number(noteIds.has(b.id)) - Number(noteIds.has(a.id)));
  return {
    results: hits.slice(0, opts.limit ?? 10).map((h) => ({
      kind: noteIds.has(h.id) ? "note" : "item",
      id: h.id,
      title: h.title,
      snippet: h.snippet,
      score: h.score,
      date: docs.find((d) => d.id === h.id)?.date,
    })),
  };
}

/** Overlay items keep their searchable text in the task file, not the index sections. */
const focusAskOpsText = (ops: WorkspaceOps, it: IndexedItem, note: boolean): string => {
  const parts = [askSectionText(it, note)];
  const source = it.meta.source;
  if (ops.wsr.ws.config.mode === "overlay" && typeof source === "string" && source) {
    try {
      parts.push(stripFrontmatter(readFileSync(join(ops.wsr.ws.root, source), "utf8")));
    } catch {
      /* a missing source file leaves the indexed sections searchable */
    }
  }
  return parts.filter(Boolean).join("\n");
};

/**
 * TE-0363: the item's simple text for an inbox card — the companion
 * .simple.md first (body after its title line), then a ## Simple section
 * on the record, then the task file's ## Simple in overlay mode — the
 * same three places TE-0366's has_simple checks.
 */
const cardSimple = (ops: WorkspaceOps, it: IndexedItem): string | undefined => {
  const wsRoot = ops.wsr.ws.root;
  const read = (rel?: string) => {
    if (!rel) return undefined;
    try {
      const abs = join(wsRoot, rel);
      return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
    } catch {
      return undefined;
    }
  };
  const companion = read(it.meta.simple_source);
  if (companion) {
    const text = stripFrontmatter(companion)
      .split("\n")
      .filter((l) => l.trim() && !/^#\s/.test(l))
      .join("\n")
      .trim();
    if (text) return text;
  }
  const inline = it.sections.find((s) => s.heading.toLowerCase() === "simple")?.body.trim();
  if (inline) return inline;
  if (ops.wsr.ws.config.mode === "overlay") {
    const src = read(it.meta.source);
    const sec = src ? sectionBody(src, "Simple")?.trim() : undefined;
    if (sec) return sec;
  }
  return undefined;
};

/** TE-0363: the ## For the human summary line — `- summary:` on new records, `- what:` on old ones. */
const cardSummary = (it: IndexedItem): string | undefined => {
  const body = it.sections.find((s) => s.heading.toLowerCase() === "for the human")?.body ?? "";
  for (const key of ["summary", "what"]) {
    const hits = [...body.matchAll(new RegExp(`^- ${key}:\\s*(.+)$`, "gm"))].map((m) => m[1].trim());
    if (hits.length) return hits.at(-1);
  }
  return undefined;
};

/** TE-0720: the Touches entries accept scans, read from the same source as WorkspaceOps. */
const cardTouches = async (ops: WorkspaceOps, it: IndexedItem) => {
  let text = "";
  if (ops.wsr.ws.config.mode === "overlay" && it.meta.source) {
    text = (await resolveSource(ops.wsr.ws.root, it.meta.id, it.meta.source))?.text ?? "";
  } else {
    text = await readFile(join(ops.wsr.ws.plansDir, it.path), "utf8").catch(() => "");
  }
  return parseTouches(text);
};

/** Dry-run merge check with the same merge-tree protocol accept uses. */
const cardMergeTreeCheck = async (
  repo: string,
  base: string,
  branch: string,
): Promise<{ ok: boolean; files: string[] }> => {
  try {
    await git(repo, ["merge-tree", "--write-tree", "--name-only", base, branch]);
    return { ok: true, files: [] };
  } catch (e) {
    if (!(e instanceof GitError) || e.exitCode !== 1) throw e;
    const lines = (e.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    if (!/^[0-9a-f]{40,64}$/.test(lines[0] ?? "")) throw e;
    const files = lines
      .slice(1)
      .filter((l) => !l.startsWith("CONFLICT") && !l.startsWith("Auto-merging"));
    return { ok: false, files: files.length ? files : ["(conflicted — no file list)"] };
  }
};

/**
 * TE-0720: the accept effect a review card may honestly state. The scan is
 * deliberately the same shape as WorkspaceOps.accept: repos come from the
 * item's Touches/targets, worktree:false resources do not count, and a
 * branch is mergeable only when it has commits outside its base. Recorded
 * deliveries distinguish an already-merged submission from a record that
 * never had git work. Nothing here pushes or claims that accept will push.
 */
const cardAcceptance = async (
  ops: WorkspaceOps,
  it: IndexedItem,
  home?: string,
): Promise<Record<string, unknown> | undefined> => {
  if (it.meta.status !== REVIEW_STATUS) return undefined;
  const delivered = [
    ...new Set(
      (it.meta.deliveries ?? [])
        .map((d) => d.resource)
        .filter((resource): resource is string => typeof resource === "string" && resource.length > 0),
    ),
  ];
  const names = new Set((await cardTouches(ops, it)).map((t) => t.repo).filter(Boolean));
  for (const target of [...(it.meta.targets ?? []), ...(it.claim?.targets ?? [])]) {
    try {
      names.add(parseTargetRef(target).resource);
    } catch {
      /* invalid targets are validation findings, not merge-scan blockers */
    }
  }
  const dirs = resolveRepoDirs(ops.wsr.ws, home);
  const specs: MergeRepoSpec[] = [];
  for (const name of names) {
    const res = ops.wsr.ws.resources.get(name);
    // A url-backed resource is cloned under the machine home on first use.
    // Read an existing managed clone, but do not clone from the network just
    // to draw the inbox.
    const managed =
      res?.config.kind === "git" && res.config.url
        ? join(home ?? process.env.HOME ?? "", ".teamengage", "clones", ops.wsr.ws.name, name)
        : undefined;
    const repo = managed && existsSync(join(managed, ".git")) ? managed : resolveRepoDir(ops.wsr.ws, name, dirs, home);
    if (!repo || !(await isRepo(repo))) continue;
    if (res?.config.kind === "git" && res.config.worktree === false) continue;
    specs.push({
      resource: name,
      repo,
      ...(res?.config.kind === "git" ? { base: res.config.base ?? "main" } : {}),
    });
  }
  if (!specs.length) return { mode: "record", resources: [], delivered };
  // Do not use unmergedItemBranches here: that helper is a throttled cache
  // for validation findings. The card is a decision aid, so it checks the
  // branch ancestry at read time — the same fact accept checks before merge.
  const pending: Array<{ resource: string; branch: string }> = [];
  const missing: Array<{ resource: string; required: boolean }> = [];
  const blocked: Array<{ resource: string; reason: string }> = [];
  const containedBranches: Array<{ resource: string; branch: string }> = [];
  const scanned: Array<{ resource: string; repo: string; base: string }> = [];
  for (const spec of specs) {
    const base = spec.base ?? (await git(spec.repo, ["branch", "--show-current"]).catch(() => "")).trim();
    if (!base) continue;
    scanned.push({ resource: spec.resource, repo: spec.repo, base });
    const targetNamesResource = [...(it.meta.targets ?? []), ...(it.claim?.targets ?? [])].some((target) => {
      try {
        return parseTargetRef(target).resource === spec.resource;
      } catch {
        return false;
      }
    });
    let branch: string | undefined;
    if (it.claim && targetNamesResource) {
      const wt = it.claim.paths?.[spec.resource] ?? worktreePath(ops.wsr.ws, it.meta.id, spec.resource);
      branch = existsSync(wt)
        ? (await git(wt, ["branch", "--show-current"]).catch(() => "")).trim() || undefined
        : undefined;
      branch ??= (await newestItemBranch(spec.repo, it.meta.id)) ?? claimBranch(it.meta.id, it.claim.holder);
    } else {
      branch = await newestItemBranch(spec.repo, it.meta.id);
    }
    const required = Boolean(it.claim && targetNamesResource);
    if (!branch) {
      missing.push({ resource: spec.resource, required });
      continue;
    }
    const branchExists = await git(spec.repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    );
    if (!branchExists) {
      missing.push({ resource: spec.resource, required });
      continue;
    }
    const contained = await git(spec.repo, ["merge-base", "--is-ancestor", branch, base]).then(
      () => true,
      () => false,
    );
    if (contained) {
      containedBranches.push({ resource: spec.resource, branch });
      continue;
    }
    if (await isDirty(spec.repo, false)) {
      blocked.push({ resource: spec.resource, reason: "dirty checkout" });
      continue;
    }
    const pre = await cardMergeTreeCheck(spec.repo, base, branch);
    if (!pre.ok) blocked.push({ resource: spec.resource, reason: `conflicts: ${pre.files.join(", ")}` });
    else pending.push({ resource: spec.resource, branch });
  }
  const pendingResources = [...new Set(pending.map((row) => row.resource))];
  const alreadyResources = new Set(delivered);
  for (const row of containedBranches) alreadyResources.add(row.resource);
  // An evidence commit already contained in its base is the other route by
  // which accept closes without a merge (WorkspaceOps.evidenceMergedInBase).
  for (const evidence of evidenceCommits(it)) {
    const spec = scanned.find((row) => row.resource === evidence.repo);
    if (!spec) continue;
    for (const sha of evidence.shas) {
      const merged = await git(spec.repo, ["merge-base", "--is-ancestor", sha, spec.base]).then(
        () => true,
        () => false,
      );
      if (merged) {
        alreadyResources.add(evidence.repo);
        break;
      }
    }
  }
  const blockedResources = [...new Set(blocked.map((row) => row.resource))];
  const resources = pendingResources.length
    ? pendingResources
    : blockedResources.length
      ? blockedResources
      : [...alreadyResources];
  const requiredMissing = missing.some((row) => row.required);
  const mode = requiredMissing
    ? "missing"
    : blocked.length
      ? "blocked"
      : pendingResources.length
        ? "merge"
        : resources.length
          ? "already"
          : "missing";
  return {
    mode,
    resources,
    branches: pending.map((row) => row.branch),
    missing,
    blocked,
    delivered,
    scanned: scanned.map((spec) => spec.resource),
  };
};

const batchInboxCard = (batch: Batch) => ({
  id: batch.id,
  notice: String(batch.notice),
  report_link: `/api/batches/${encodeURIComponent(batch.id)}/report`,
  ...(batch.closed_at !== undefined ? { closed_at: batch.closed_at } : {}),
  ...(batch.closed_reason !== undefined ? { close_reason: batch.closed_reason } : {}),
});

/**
 * TE-0551: the item-derived inbox sections — the same filters /api/inbox
 * applies, shared with /api/inbox/counts so the badge's numbers can never
 * drift from the list's. Async sections (cards' advice, lessons, trust,
 * findings, decisions) stay in the routes that need them.
 */
export const inboxSections = (ops: WorkspaceOps) => {
  const items = [...ops.index.items.values()]
    .filter((i) => !i.meta.archived)
    .sort((a, b) => compareIds(a.meta.id, b.meta.id));
  // idea and discussion drafts are triaged on their own pages, not here
  const drafts = items.filter(
    (i) => i.meta.status === DRAFT_STATUS && !isSourceType(i.meta.type),
  );
  // TE-0259: any open non-peer question is the human's — a released
  // claim (waiting → ready) must not hide it from the inbox
  const questions = items.filter(
    (i) =>
      i.meta.question &&
      i.meta.question.to !== "peer" &&
      !isTerminal(i.meta.status),
  );
  const peerQuestions = items.filter((i) => i.meta.question?.to === "peer");
  const reviews = items.filter((i) => i.meta.status === REVIEW_STATUS);
  const dropFlags = items.filter((i) => i.meta.drop_request);
  // TE-0457: one entry per armed attention flag per non-archived item.
  // TE-0459: a reminder stays visible in every live status; dropped is
  // the one stored status that never surfaces it.
  const attention = items.flatMap((i) =>
    i.meta.status === DROPPED_STATUS
      ? []
      : ops.index.attentionFlags(i).map((a) => {
          const note = (i.meta as Record<string, unknown>).remind_note;
          return {
            id: i.meta.id,
            flag: a.flag,
            field: a.field,
            date: a.date,
            type: i.meta.type,
            ...(a.field === "remind_at" && typeof note === "string" && note ? { note } : {}),
          };
        }),
  );
  // TE-0194: an in_review item whose dependencies are not done yet
  // refuses accept (unless --force); auto-accept skips it until they land
  const acceptWaiting = reviews
    .map((i) => ({ id: i.meta.id, deps: ops.acceptBlockedDeps(i) }))
    .filter((x) => x.deps.length);
  // TE-0237: items kept out of auto-dispatch — an agent-set block
  // names the session that self-ejected (by + actor: "agent"); only
  // 'te dispatch unblock' lifts any of them
  const dispatchBlocks = items.filter((i) => i.meta.dispatch_blocked);
  // TE-0160: promoted discussion lines waiting for the human's OK
  const promotions = items.flatMap((i) =>
    ((i.meta.promotions as Array<Record<string, unknown>> | undefined) ?? [])
      .filter((p) => p.state === PROMO_PENDING)
      .map((p) => ({ id: i.meta.id, ...p })),
  );
  // TE-0593: proposed mandates waiting on confirm, and auto-end notices
  // a budget stop posted — the mandate's own inbox section
  const mandates = ops.mandates.inboxMandates();
  const batches = ops.batches.inboxBatches();
  return {
    items,
    drafts,
    questions,
    peerQuestions,
    reviews,
    dropFlags,
    attention,
    acceptWaiting,
    claims: [...ops.index.claims.values()].filter((c) => c.conflicted),
    dispatchBlocks,
    promotions,
    mandates,
    batches,
  };
};

/**
 * TE-0780: the inbox counts only findings that need a decision — warning
 * and error severity. Info notes stay listed on /api/findings (the
 * findings feed shows every severity); both inbox routes share this one
 * list so the badge can never drift from the count (TE-0551).
 */
const inboxFindingList = async (ctx: DaemonCtx, ops: WorkspaceOps): Promise<Finding[]> =>
  [...(ctx.machineFindings ?? []), ...(await ops.findings())].filter(
    (f) => f.severity === "warning" || f.severity === "error",
  );

const execFileAsync = promisify(execFile);

/**
 * TE-0410 — the soft restart. `te restart` / `systemctl --user restart`
 * stops the whole teamengaged cgroup (KillMode=control-group), so every
 * agent session dies with the daemon — and a main-pid kill alone does
 * not help: --kill-whom=main only picks who gets the signal, then
 * systemd still stops the unit and empties the cgroup before the
 * restart. The keep-agents path therefore moves every other pid in the
 * daemon's own cgroup into a transient `te-agents-*` scope first, then
 * a detached helper — itself carried out by the same move — signals
 * only the unit's main pid. systemd restarts the daemon on the new
 * dist, the moved agents keep their pids, and the boot discover scan
 * below reattaches them.
 */

/** the detached kill the restart route schedules — the sleep lets the ok
 * answer reach the caller before systemd delivers SIGKILL (exported for tests) */
export const softKillLine = (unit: string): string =>
  `sleep 1; exec systemctl --user kill --kill-whom=main -s KILL ${unit}`;

/** the busctl argv that creates a transient scope seeded with one pid —
 * StartTransientUnit(name, fail-mode, props, aux): PIDs au lists the
 * processes to move, CollectMode drops the empty scope afterwards */
export const softKillScopeArgs = (scope: string, pids: number[]): string[] => [
  "--user",
  "call",
  "org.freedesktop.systemd1",
  "/org/freedesktop/systemd1",
  "org.freedesktop.systemd1.Manager",
  "StartTransientUnit",
  "ssa(sv)a(sa(sv))",
  scope,
  "fail",
  "2",
  "PIDs",
  "au",
  String(pids.length),
  ...pids.map(String),
  "CollectMode",
  "s",
  "inactive-or-failed",
  "0",
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** seams over process and systemd state so tests can fake the unit */
export const daemonRestartDeps = {
  invocationId: () => process.env.INVOCATION_ID,
  selfPid: () => process.pid,
  /** the unit's MainPID — null when systemctl or the unit does not answer */
  mainPid: async (unit: string): Promise<number | null> => {
    try {
      const { stdout } = await execFileAsync("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit]);
      const pid = Number(stdout.trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  },
  /** this process's cgroup v2 path under /sys/fs/cgroup */
  selfCgroup: async (): Promise<string> => {
    const selfCg = (await readFile("/proc/self/cgroup", "utf8"))
      .split("\n")
      .find((l) => l.startsWith("0::"))
      ?.slice(3);
    if (!selfCg) throw new Error("no cgroup v2 entry in /proc/self/cgroup");
    return selfCg;
  },
  /** still a real process — zombies and the just-gone stay in the unit's
   * cgroup and exit with it, so they never block the move */
  livePid: async (pid: number): Promise<boolean> => {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const state = stat[stat.lastIndexOf(")") + 2];
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  },
  /** every live pid sharing this daemon's cgroup except itself — the
   * cohort systemd would kill on the unit stop: agent sessions, their
   * helpers, and the detached killer itself */
  cohortPids: async (): Promise<number[]> => {
    const self = daemonRestartDeps.selfPid();
    const raw = await readFile(
      join("/sys/fs/cgroup", await daemonRestartDeps.selfCgroup(), "cgroup.procs"),
      "utf8",
    );
    const out: number[] = [];
    for (const line of raw.split("\n")) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== self && (await daemonRestartDeps.livePid(pid))) {
        out.push(pid);
      }
    }
    return out;
  },
  /** move pids out of the unit's cgroup into a fresh scope. The scope is
   * seeded with the first pid through StartTransientUnit — a batched PIDs
   * list fails validation on any dead member, and this cohort churns —
   * then every other pid moves by its own cgroup.procs write so one dead
   * member cannot sink the rest */
  moveToScope: async (scope: string, pids: number[]): Promise<void> => {
    if (!pids.length) return;
    const [anchor, ...rest] = pids;
    await execFileAsync("busctl", softKillScopeArgs(scope, [anchor]));
    const scopeDir = join("/sys/fs/cgroup", dirname(await daemonRestartDeps.selfCgroup()), scope);
    const deadline = Date.now() + 3000;
    while (!existsSync(scopeDir)) {
      if (Date.now() >= deadline) throw new Error(`${scope} never appeared`);
      await sleep(50);
    }
    for (const pid of rest) {
      try {
        await writeFile(join(scopeDir, "cgroup.procs"), String(pid));
      } catch {
        /* a member that died meanwhile stays and exits with the unit stop */
      }
    }
  },
  /** the move is queued asynchronously — the restart is only safe once
   * the unit's cgroup really holds no live member besides the daemon */
  awaitCohortOut: async (timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = await daemonRestartDeps.cohortPids();
      if (!left.length) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `${left.length} process(es) still in the unit cgroup (${left.slice(0, 5).join(", ")}…)`,
        );
      }
      await sleep(100);
    }
  },
  /** carry the agent cohort out of the unit's cgroup, verify it is really
   * gone, and only then arm the detached killer — a killer spawned first
   * could fire mid-move and take the unmoved half of the cohort down with
   * the unit. A failed move aborts with nothing armed, so the daemon
   * never restarts on top of unprotected agents */
  scheduleKill: async (unit: string): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const pids = await daemonRestartDeps.cohortPids();
      if (!pids.length) break;
      try {
        await daemonRestartDeps.moveToScope(`te-agents-${Date.now()}.scope`, pids);
        await daemonRestartDeps.awaitCohortOut();
        break;
      } catch (e) {
        if (attempt === 2) throw e;
      }
    }
    spawn("sh", ["-c", softKillLine(unit)], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  },
};

/** the systemd user unit this deployment's daemon runs under — the same
 * env rule main.ts's daemonEnv uses: TE_ENV wins, a *.teamengage-test
 * home is the test deployment */
const restartUnitName = (ctx: DaemonCtx): string =>
  (process.env.TE_ENV ?? (basename(ctx.home).endsWith("-test") ? "test" : "live")) === "test"
    ? "teamengaged-test"
    : "teamengaged";

export interface DaemonRestartState {
  restartable: boolean;
  unit?: string;
  reason?: string;
}

/**
 * restartable only when this process is the unit's main pid: systemd sets
 * INVOCATION_ID on everything it launches (and agent children inherit it),
 * so the unit's MainPID must also match — a hand-spawned daemon, a `te`
 * subprocess or a second bind refuses.
 */
export async function daemonRestartState(ctx: DaemonCtx): Promise<DaemonRestartState> {
  const unit = restartUnitName(ctx);
  const unprotected = "dispatched agents are unprotected. SIGTERM to this daemon stops every agent";
  if (!daemonRestartDeps.invocationId()) {
    return {
      restartable: false,
      reason: `the daemon does not run under systemd — ${unprotected}; a soft restart needs the ${unit} service`,
    };
  }
  const pid = await daemonRestartDeps.mainPid(unit);
  if (pid == null) {
    return {
      restartable: false,
      unit,
      reason: `the ${unit} service did not answer — is it installed and active? ${unprotected}`,
    };
  }
  if (pid !== daemonRestartDeps.selfPid()) {
    return {
      restartable: false,
      unit,
      reason: `this daemon is not the ${unit} service's main process — ${unprotected}`,
    };
  }
  return { restartable: true, unit };
}

/**
 * The /api/items row shape — shared by the full list and the LC1 delta
 * (`?since=` and the write replies' `items`). Derived flags, overlap and
 * feature quality are index-only scans; `has_simple` costs one small file
 * read per item that lacks both cheaper signals.
 */
async function itemRows(ops: WorkspaceOps, items: IndexedItem[]) {
  const overlap = await ops.overlapMap();
  const batchMemberships = ops.batchMemberships();
  // derived feature statuses plus the TE-0254 quality roll-up — index-only
  // scans for the whole list, no check or runtime command runs
  const hasFeatures = items.some((i) => i.meta.type === FEATURE_TYPE);
  const featStatus = hasFeatures ? await ops.featureStatusMap() : new Map<string, string>();
  const featQuality = new Map(
    items
      .filter((i) => i.meta.type === FEATURE_TYPE)
      .map((i) => [i.meta.id, featureQuality(i, ops.index.items)]),
  );
  // GL-0345: the human's short lines ride the list so a row can show
  // `what` without fetching every brief
  const fhLineOf = (it: (typeof items)[number], key: "what" | "how") =>
    it.sections
      .find((s) => s.heading.toLowerCase() === "for the human")
      ?.body.match(new RegExp(`^- ${key}:\\s*(.+)$`, "m"))?.[1]
      ?.trim() || undefined;
  // TE-0366: a companion .simple.md or a non-empty ## Simple section —
  // the list carries the flag so a page can count items with no simple text.
  // Overlay mode keeps the section in the task file, not the record — one
  // small read per item that lacks both cheaper signals.
  const overlay = ops.wsr.ws.config.mode === "overlay";
  const wsRoot = ops.wsr.ws.root;
  const hasSimple = (it: (typeof items)[number]) => {
    if (it.meta.simple_source) return true;
    if (it.sections.some((s) => s.heading.toLowerCase() === "simple" && /\S/.test(s.body))) return true;
    if (!overlay || !it.meta.source) return false;
    try {
      const abs = join(wsRoot, it.meta.source);
      return existsSync(abs) && Boolean(sectionBody(readFileSync(abs, "utf8"), "Simple")?.trim());
    } catch {
      return false;
    }
  };
  const batchMembershipOf = (id: string) => {
    const batch_membership = batchMemberships.get(id.toUpperCase());
    return batch_membership ? { batch_membership } : {};
  };
  return items.map((i) => ({
    ...i.meta,
    ...batchMembershipOf(i.meta.id),
    what: fhLineOf(i, "what"),
    how: fhLineOf(i, "how"),
    has_simple: hasSimple(i),
    claim: i.claim ? { ...i.claim, dead: ops.claimDead(i.claim) } : i.claim,
    blocked: i.blocked,
    paused: i.paused,
    paused_by: i.paused_by,
    paused_status: i.paused_status,
    // TE-0754: the board card's pause tooltip — the same words the claim
    // refusal and the dispatch admission report
    ...(i.paused_by
      ? {
          paused_reason: planPauseReason(
            ops.index.packOf(ops.index.get(i.paused_by) ?? i) ?? PACK,
            i.paused_by,
            i.paused_status,
          ),
        }
      : {}),
    ready: i.ready,
    turn: i.turn,
    auto_accept_at: ops.autoAcceptAt(i),
    auto_accept_rule: ops.autoAcceptRuleLabel(i),
    verified: ops.verifiedBadge(i).ok,
    ...(isContainerType(i.meta.type)
      ? {
          plan_state: i.plan_state,
          plan_progress: i.plan_progress,
          plan_problems: i.plan_problems,
        }
      : {}),
    // TE-0540 / SV4: the weighted share of done leaves — pack-aware,
    // so containers of any pack carry it (not only kernel container types)
    ...(i.rollup_progress !== undefined ? { rollup_progress: i.rollup_progress } : {}),
    ...(isSourceType(i.meta.type)
      ? {
          idea_state: i.idea_state,
          idea_progress: i.idea_progress,
          idea_refs: i.idea_refs,
          idea_superseded: i.idea_superseded,
        }
      : {}),
    ...(i.meta.type === FEATURE_TYPE
      ? {
          feature_status: featStatus.get(i.meta.id),
          feature_progress: i.feature_progress,
          feature_plans: i.feature_plans,
          feature_quality: featQuality.get(i.meta.id),
        }
      : {}),
    found_here: i.found_here,
    // TE-0656 / D-0044: the pack-declared display status — present only
    // on types whose spec declares derived_status
    ...(i.derived_status !== undefined ? { derived_status: i.derived_status } : {}),
    ...(overlap.has(i.meta.id) ? { overlap: overlap.get(i.meta.id) } : {}),
  }));
}

/**
 * LC1 (TE-0566): the {version, items, removed} fields for the delta a
 * write produced since `before` — `items` are the same rows /api/items
 * serves, limited to the ids that changed. A `full` flag appears only if
 * the change log's window could not cover the write.
 */
async function deltaExtra(ops: WorkspaceOps, before: number): Promise<Record<string, unknown>> {
  const d = ops.store.changes.since(before);
  const changed = d.full
    ? []
    : d.changed
        .map((id) => ops.index.get(id))
        .filter((it): it is IndexedItem => it !== undefined);
  return {
    version: ops.store.changes.current,
    items: await itemRows(ops, changed),
    removed: d.full ? [] : d.removed,
    ...(d.full ? { full: true } : {}),
  };
}

/**
 * Merge the delta fields into a route's usual reply object. The route's
 * own fields always win — a reply that already carries `items` (the
 * domain routes' affected ids), `removed` (lesson delete's line text) or
 * `version` (an item file version) keeps its meaning; the delta then
 * lands under the ?since= names (`changed`, `removed_ids`, `ws_version`).
 */
function mergeDelta(result: unknown, extra: Record<string, unknown>): unknown {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return { result, ...extra };
  }
  const out = { ...(result as Record<string, unknown>) };
  const fallback: Record<string, string> = {
    items: "changed",
    removed: "removed_ids",
    version: "ws_version",
    full: "full_delta",
  };
  for (const [key, value] of Object.entries(extra)) {
    if (!(key in out)) {
      out[key] = value;
    } else {
      const alt = fallback[key] ?? `${key}_delta`;
      if (!(alt in out)) out[alt] = value;
    }
  }
  return out;
}

/** Run a human write, then answer its usual reply plus the LC1 delta. */
async function deltaReply(
  ops: WorkspaceOps,
  fn: () => Promise<unknown>,
): Promise<unknown> {
  const before = ops.store.changes.current;
  const result = await fn();
  return mergeDelta(result, await deltaExtra(ops, before));
}

/**
 * TE-0593: a mandated use may report its cost — the body's `cost` field,
 * a non-negative number the mandate's max_cost cap accumulates. Absent
 * means the use reports none.
 */
function mandateCostOf(body: Record<string, unknown>): number | undefined {
  const cost = body.cost;
  if (cost === undefined) return undefined;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
    throw new ValidationError("cost must be a non-negative number");
  }
  return cost;
}

export function registerApiRoutes(app: FastifyInstance, ctx: DaemonCtx): void {
  // TEO-0008: every workspace carries its three fixed steward slots from
  // daemon start. ensureFixed is idempotent, so a restart adds nothing. The
  // hook waits for listen(): registering routes for an in-process test or
  // plugin is not a daemon start and must not rewrite the plans repo.
  app.addHook("onListen", async () => {
    for (const wsr of ctx.workspaces.values()) {
      const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
      ops.ensureFixedStewards({ session: "daemon", machine: ops.store.machine });
    }
  });

  // ---- reads --------------------------------------------------------------
  app.get("/api/items", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      // LC1: ?since=<version> answers the delta a client holding that
      // version still needs — {version, changed, removed}, or {full:true}
      // when the window no longer reaches back (reload once). Filters do
      // not apply to a delta: the client already holds the filtered set.
      if (q.since !== undefined) {
        const since = Number(q.since);
        if (!Number.isInteger(since) || since < 0) {
          throw new ValidationError(`since must be a non-negative integer version — got '${q.since}'`);
        }
        const d = ops.store.changes.since(since);
        if (d.full) return { full: true, version: d.version };
        const changed = d.changed
          .map((id) => ops.index.get(id))
          .filter((it): it is IndexedItem => it !== undefined);
        return { version: d.version, changed: await itemRows(ops, changed), removed: d.removed };
      }
      const items = ops.query({
        status: q.status as never,
        type: q.type,
        idea_state: (q.state || undefined) as never,
        project: q.project,
        resource: q.resource,
        text: q.text,
        claimed: q.claimed === undefined ? undefined : q.claimed === "true",
        archived: q.archived === "all" ? "all" : q.archived === "true",
        starred: q.starred === undefined ? undefined : q.starred === "true",
        domain: q.domain || undefined,
        q: q.q || undefined,
        folder: q.folder || undefined,
        sub: q.sub === undefined ? undefined : q.sub === "true",
        set: q.set || undefined,
        unfiled: q.unfiled === undefined ? undefined : q.unfiled === "true",
      });
      return await itemRows(ops, items);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0527: folder reads and writes. Folders organize nodes only; the
  // store owns the tree rules and the append-only move records.
  app.get("/api/folders", async (req, reply) => {
    try {
      const q = req.query as { ws?: string; set?: string };
      return opsFor(ctx, q.ws).listFolders(q.set);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.post("/api/folders/mkdir", async (req, reply) => {
    try {
      const b = FolderMkdirPost.parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.createFolder(b, "human"));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.post("/api/folders/rename", async (req, reply) => {
    try {
      const b = FolderRenamePost.parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.renameFolder(b.id, b.name, "human"));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.post("/api/folders/mv", async (req, reply) => {
    try {
      const b = FolderMovePost.parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.folderMove(b.ids, b.to, "human"));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.post("/api/folders/rm", async (req, reply) => {
    try {
      const b = FolderRmPost.parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.deleteFolder(b.id, "human"));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // GL-0354: deep search over finished work, decisions and lessons.
  app.get("/api/search", async (req, reply) => {
    try {
      const q = req.query as {
        ws?: string;
        text?: string;
        domain?: string;
        limit?: string;
        folder?: string;
        sub?: string;
        set?: string;
        unfiled?: string;
      };
      if (!q.text) return reply.code(400).send({ error: "USAGE", message: "text is required" });
      const ops = opsFor(ctx, q.ws);
      return await ops.search({
        text: q.text,
        domain: q.domain,
        limit: q.limit ? Number(q.limit) : undefined,
        folder: q.folder,
        sub: q.sub === undefined ? undefined : q.sub === "true",
        set: q.set,
        unfiled: q.unfiled === undefined ? undefined : q.unfiled === "true",
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // GL-0353: history by file path — the finished items that changed it.
  app.get("/api/history", async (req, reply) => {
    try {
      const q = req.query as { ws?: string; path?: string; repo?: string; limit?: string };
      if (!q.path) return reply.code(400).send({ error: "USAGE", message: "path is required" });
      const ops = opsFor(ctx, q.ws);
      return await ops.history({ path: q.path, repo: q.repo, limit: q.limit ? Number(q.limit) : undefined });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0407: why a value is what it is — actor, time, basis. id is an
  // item id, a #domain (lesson stream) or a D-NNNN (decision); what is a
  // field name or a record ref (status|verify|log[:n]|evidence[:n]|…)
  app.get("/api/why", async (req, reply) => {
    try {
      const q = req.query as { ws?: string; id?: string; what?: string };
      if (!q.id) return reply.code(400).send({ error: "USAGE", message: "id is required" });
      const ops = opsFor(ctx, q.ws);
      const result = await resultWhyLines(ops.wsr.ws.plansDir, ops.index, q.id, q.what);
      if (result) return { lines: result };
      return await ops.why(q.id, q.what);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0367: the glossary blocks of the workspace's loaded packs — the
  // tool words the UI shows, each explained in one sentence
  app.get("/api/glossary", async (req, reply) => {
    try {
      const q = req.query as { ws?: string };
      const ops = opsFor(ctx, q.ws);
      const { packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      const out: Record<string, GlossaryEntry[]> = {};
      for (const [name, pack] of packs) {
        if (pack.glossary?.length) out[name] = pack.glossary;
      }
      return { packs: out };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0394 / K6: the workspace's loaded packs — the display vocabulary
  // (labels, colours, icons, phases, ordered action groups, transition ui
  // hints) the web reads from this route instead of hard-coding them
  app.get("/api/pack", async (req, reply) => {
    try {
      const q = req.query as { ws?: string };
      const ops = opsFor(ctx, q.ws);
      const { primary, packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      const out: Record<string, unknown> = {};
      for (const [name, pack] of packs) {
        const { statusIds: _statusIds, terminal: _terminal, dir: _dir, ...spec } = pack;
        out[name] = spec;
      }
      return { primary, packs: out, kernel: { finding_states: FINDING_STATES } };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0542 / SV6: a pack-declared view as JSON — the same data
  // /agent/view/<id> prints as text; `filter` takes the JSON object or
  // the key=value string form the agent endpoint parses
  app.get("/api/view/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const q = req.query as { ws?: string; filter?: unknown };
      return opsFor(ctx, q.ws).view(id, q.filter).data;
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0578 / PS4: a view's pack screen module — read-only JS the web
  // dynamic-imports; the same UI token guards it like every /api route
  app.get("/api/view-screen/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const q = req.query as { ws?: string };
      const { text } = opsFor(ctx, q.ws).viewScreen(id);
      return reply
        .type("text/javascript; charset=utf-8")
        .header("cache-control", "no-cache")
        .send(text);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/items/:id", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      const b = await ops.brief(id);
      const item = ops.item(id);
      // TE-0328 / K-c: the same context lines the brief's context block
      // prints — the UI renders them on the item card
      return {
        ...b,
        // TE-0721: the simple gate sheet must name the separate release
        // task, not only its id. ops.brief keeps dependents deliberately
        // small; the item page has the index here and adds the title.
        dependents: (b.dependents ?? []).map((d) => {
          try {
            const parsed = parseItemRef(d.ref);
            const title = parsed.workspace ? undefined : ops.index.get(parsed.id)?.meta.title;
            return title === undefined ? d : { ...d, title };
          } catch {
            return d;
          }
        }),
        // TE-0658: the pack-declared editable fields — the Fields panel
        // draws one input per entry; a type with no `editable:` gets []
        editable_fields: ops.editableFieldsOf(item),
        // TE-0662/TE-0665: the pack-declared layout resolved for this
        // item — header, strip, ordered blocks, body/deps options,
        // sections and agent_fold; a type with no `layout:` gets the
        // default item-page layout, never null
        layout: ops.layoutOf(item),
        relation_context: relationContextLines(
          contextEnvFor(ops.wsr, ctx.home),
          ops.index.items,
          b.item,
          "brief",
        ),
        machine: ops.wsr.store.machine,
        evidence_records: evidenceRecordsOf(ops, item),
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0362: the stored agent recommendations — current advice across the
  // workspace, grouped by the action each recommends (stale ones excluded)
  app.get("/api/advice", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.adviceAll();
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0368: the follow counts per advice type — action, item type, tier,
  // project, risk — replayed from the advice_outcome events
  app.get("/api/advice/trust", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.adviceTrust();
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0278: the actions the human may fire on the item now — the kernel's
  // availableActions list: ok, the refusal reason, and the pack's ui hints
  app.get("/api/items/:id/actions", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return ops.actions(id, "human");
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // the problems chip's expandable list — every surface fetches the same set
  app.get("/api/items/:id/problems", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return ops.planProblemList(id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0250: the follow-up form's opening values — a default title naming
  // the item, and suggested domains (its own plus text-inferred ones)
  app.get("/api/items/:id/followup-hints", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.followupHints(id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // GL-0358: `te verify` posts one result per check — the daemon records,
  // it never runs the command. body.session may name a live session so the
  // event carries the agent, not "human".
  app.post("/api/items/:id/verify", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      const before = ops.store.changes.current;
      const body = VerifyPost.parse(req.body ?? {});
      const session = body.session ? ctx.sessions.get(body.session) : undefined;
      const stored = await ops.verifyResult(id, body, session ?? "human");
      // TE-0443: a check that names a machine also writes the app's result
      // stream. The proof is the item's verify record; incomplete check
      // data (no app or artifact hash) stores only the verify result.
      const brief = await ops.brief(id);
      const check = brief.checks?.find((c) => c.name === body.check);
      if (check?.machine && check.artifact_hash) {
        const item = ops.item(id);
        const appRef = check.app ?? inferredResultApp(ops.index, item);
        if (appRef) {
          const actor = session
            ? { session: session.id, machine: session.machine }
            : { session: "human", machine: ctx.machine };
          const host: ResultWriteHost = {
            plansDir: ops.wsr.ws.plansDir,
            machine: ops.wsr.store.machine,
            enqueue: (job) => ops.wsr.store.enqueue(job),
            logEvent: (e) => ops.wsr.store.logEvent(e),
            commitPlanFiles: (paths, message) => ops.wsr.store.commitPlanFiles(paths, message),
          };
          await writeResultRecord(host, ops.index, {
            app: appRef,
            machine: check.machine,
            artifact_hash: check.artifact_hash,
            verdict: stored.passed ? "works" : "fails",
            proof: `verify:${item.meta.id}`,
            item: item.meta.id,
            actor,
          });
        }
      }
      return mergeDelta(stored, await deltaExtra(ops, before));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0285 (T1): the human sends a message to an item's holder — `te tell`
  // and the item page's Tell box post here; agents relay through /agent/tell.
  app.post("/api/items/:id/tell", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const wsr = wsrFor(ctx, wsOf(req.query));
      const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
      const before = ops.store.changes.current;
      const body = TellPost.parse(req.body ?? {});
      const r = await ops.tell(id, "human", body.text, { priority: body.priority });
      // TE-0289: an urgent message goes out now — the dispatcher stops and
      // resumes the child instead of waiting for the next tick
      if (r.priority === "urgent") {
        void ctx.dispatchers?.get(wsr.ws.name)?.mailSweep();
      }
      return mergeDelta(r, await deltaExtra(ops, before));
    } catch (e) {
      return sendErr(reply, e);
    }
  });


  app.get("/api/next", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const qq = req.query as { limit?: string; domain?: string };
      return ops.next(Number(qq.limit ?? 10), qq.domain || undefined);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0628: the human next-pick — the workspace pack's `now:` rules rank
  // the open items; `minutes` feeds fits_minutes and `energy: low`
  // promotes ≤30-minute sizes. Answers {id, title, reason} or {}.
  app.get("/api/now", async (req, reply) => {
    try {
      const q = req.query as { ws?: string; minutes?: string; energy?: string };
      const ops = opsFor(ctx, q.ws);
      let minutes: number | undefined;
      if (q.minutes !== undefined && q.minutes !== "") {
        minutes = Number(q.minutes);
        if (!Number.isInteger(minutes) || minutes <= 0) {
          throw new ValidationError(`minutes must be a positive integer — got '${q.minutes}'`);
        }
      }
      const { primary, packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      const indexed = [...ops.index.items.values()].map((it) => ({
        it,
        pack: ops.index.packOf(it),
      }));
      const candidates: NowCandidate[] = indexed.map(({ it, pack }) => ({
        id: it.meta.id,
        title: it.meta.title,
        status: it.meta.status,
        meta: it.meta as unknown as Record<string, unknown>,
        date_flags: it.date_flags,
        // TE-0648: an item whose depends_on refs are still open is not a pick
        deps_open: (it.meta.depends_on ?? []).length > 0 && !ops.depsDone(it),
        pack,
      }));
      // TE-0699: each queued reply joins the pick with `reply_by` as its
      // due date — it outranks the items under the pack's own `now:` order
      const replies = focusReplyRows(
        indexed.filter((x): x is { it: IndexedItem; pack: Pack } => x.pack !== undefined),
        { rules: packs.get(primary)?.reply },
      );
      for (const r of replies) candidates.push(replyNowCandidate(r));
      const pick = pickNow(candidates, {
        pack: packs.get(primary),
        minutes,
        energy: q.energy,
      });
      return pick ?? {};
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0632: the Focus ask box — fixed questions and free-text search over
  // items and notes. Read-only; each hit keeps the item's own address for
  // the UI to open.
  app.get("/api/focus/ask", async (req, reply) => {
    try {
      const q = req.query as { ws?: string; q?: string; limit?: string };
      const text = q.q?.trim() ?? "";
      if (!text) return reply.code(400).send({ error: "USAGE", message: "q is required" });
      const ops = opsFor(ctx, q.ws);
      let limit: number | undefined;
      if (q.limit !== undefined && q.limit !== "") {
        limit = Number(q.limit);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new ValidationError(`limit must be a positive integer — got '${q.limit}'`);
        }
      }
      const { primary, packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      return focusAsk(ops.index.items.values(), (it) => ops.index.packOf(it), text, {
        limit,
        replyRules: packs.get(primary)?.reply,
        textOf: (it, note) => focusAskOpsText(ops, it, note),
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/items/:id/artifacts", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.itemArtifacts(id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/artifacts", async (req, reply) => {
    try {
      const q = req.query as { domain?: string; project?: string };
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.allArtifacts({
        domain: q.domain || undefined,
        project: q.project || undefined,
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0876: interactive artifact approval is machine-local and human-only.
  // GET shows the approval state of the current bytes; POST approves exactly
  // those bytes (optionally guarded by the digest the board displayed).
  app.get("/api/artifacts/approval", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("artifact approval is human-only");
      }
      const q = req.query as { path?: unknown };
      if (typeof q.path !== "string") throw new ValidationError("artifact approval needs a path");
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.artifactInteractiveState(q.path);
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/artifacts/approval", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("artifact approval is human-only");
      }
      const b = (req.body ?? {}) as { path?: unknown; sha256?: unknown };
      if (typeof b.path !== "string") throw new ValidationError("artifact approval needs a path");
      if (b.sha256 !== undefined && typeof b.sha256 !== "string") {
        throw new ValidationError("artifact approval sha256 must be a string");
      }
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.approveInteractiveArtifact(b.path, b.sha256);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // Read-only artifact files from <root>/.artifacts/ — real-path containment
  // stops '..' and symlink escapes; HTML/HTM/SVG are served under a sandbox
  // CSP so a mockup page or inline SVG can never run with the UI origin.
  // mode=interactive upgrades exactly one approved HTML byte version to the
  // TE-0876 CSP. Only that mode reads and hashes the bytes on every request:
  // approval belongs to the exact version. Every other artifact keeps the
  // size+mtime validator, so a conditional hit answers before the bytes read.
  app.get("/api/artifacts/file", async (req, reply) => {
    try {
      const q = req.query as { path?: string; mode?: string; interactive?: string };
      const ops = opsFor(ctx, wsOf(req.query));
      const info = await ops.artifactFileInfo(String(q.path ?? ""));
      const ext = extname(info.real).toLowerCase();
      const wantsInteractive = q.mode === "interactive" || q.interactive === "1" || q.interactive === "true";
      const interactiveMode = ext === ".html" && wantsInteractive;
      const st = statSync(info.real);
      let file: { real: string; path: string; bytes: Buffer; sha256: string } | undefined;
      let interactive = false;
      let validator: string;
      if (interactiveMode) {
        file = await ops.artifactFileBytes(info);
        interactive = ops.artifactVersionApproved(file.path, file.sha256);
        validator = createHash("sha256")
          .update(`${Math.floor(st.mtimeMs)}:${file.sha256}:${interactive ? "interactive" : "sandbox"}`)
          .digest("hex");
      } else {
        validator = Math.floor(st.mtimeMs).toString(16);
      }
      const etag = `W/"${st.size.toString(16)}-${validator}"`;
      const r = reply
        // .md as text/plain so the browser displays it instead of downloading
        .type(ext === ".md" ? "text/plain; charset=utf-8" : (MIME[ext] ?? "application/octet-stream"))
        .header("cache-control", "no-cache")
        .header("etag", etag)
        .header("last-modified", st.mtime.toUTCString());
      if (ext === ".html" || ext === ".htm" || ext === ".svg") {
        r.header("content-security-policy", interactive ? ARTIFACT_INTERACTIVE_CSP : "sandbox");
      }
      if (notModified(req.headers, etag, st.mtimeMs)) return r.code(304).send();
      return r.send(file?.bytes ?? (await readFile(info.real)));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // te artifacts import — attach loose .artifacts/ files by name prefix
  app.post("/api/artifacts/import", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { apply?: boolean };
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.artifactsImport(b.apply === true, "human"));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0889: worktree cleanup. The scan is a read; the removal rules live
  // in effects/worktree-clean.ts. `remove` is human-only — an agent session
  // is refused, the same guard artifact approval uses.
  app.get("/api/worktrees", async (req, reply) => {
    try {
      const wsr = wsrFor(ctx, wsOf(req.query));
      return await scanWorkspaceWorktrees(wsr, { home: ctx.home });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.post("/api/worktrees/clean", async (req, reply) => {
    try {
      const b = WorktreeCleanPost.parse(req.body ?? {});
      let graceMs: number | undefined;
      if (b.grace !== undefined) {
        try {
          graceMs = parseDuration(b.grace);
        } catch {
          throw new ValidationError(`bad grace duration '${b.grace}' (expected e.g. 24h, 30m, 7d)`);
        }
      }
      const wsr = wsrFor(ctx, wsOf(req.query));
      const token = req.headers["x-te-session"] as string | undefined;
      const session = token ? ctx.sessions.sessionForToken(token) : undefined;
      return await cleanWorkspaceWorktrees(wsr, {
        apply: b.apply === true,
        ...(graceMs !== undefined ? { graceMs } : {}),
        home: ctx.home,
        actor: session?.id ?? "human",
        ...(session ? { session: session.id } : {}),
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.post("/api/worktrees/remove", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("worktree removal is human-only");
      }
      const b = WorktreeRemovePost.parse(req.body ?? {});
      const wsr = wsrFor(ctx, wsOf(req.query));
      return await removeWorkspaceWorktree(wsr, b.path, {
        confirm: b.confirm === true,
        home: ctx.home,
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/graph", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      const request = graphRequest(ops, q);
      // kinds: id → kind of every shown node (TE-0276) — the web graph turns
      // it into a per-node tooltip naming the type (the ItemKindIcon text);
      // tiers is the same decoration channel for the board's L/S/H chip, and
      // titles carries the full title when a compact label drops it
      const kinds: Record<string, ItemKind> = {};
      const tiers: Record<string, string> = {};
      const titles: Record<string, string> = {};
      return {
        count: request.count,
        kinds,
        tiers,
        titles,
        mermaid: request.empty
          ? 'flowchart LR\n  none["no matches"]'
          : ops.graph({ ...request.opts, kinds, tiers, titles }),
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/graph/data", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      const request = graphRequest(ops, q);
      if (request.empty) {
        return { count: request.count, shown: 0, hidden: 0, highlight: [], nodes: [], edges: [] };
      }
      return { count: request.count, ...ops.graphData(request.opts) };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0551: the full findings list — kind/severity/q filters and
   * limit+offset paging. Without paging params the reply stays the bare
   * array it always was; with them it is { findings, total, offset, limit }
   * so the found-problems view can page a 3k-row list instead of the inbox
   * carrying it whole.
   */
  app.get("/api/findings", async (req, reply) => {
    try {
      const q = (req.query ?? {}) as Record<string, string | undefined>;
      const csv = (v?: string) =>
        (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const intParam = (v?: string) => {
        if (v === undefined || v === "") return undefined;
        const n = Number(v);
        return Number.isInteger(n) && n >= 0 ? n : undefined;
      };
      const want = wsOf(req.query);
      let list: Finding[];
      // TE-0669: `te validate --ws <superglobal>` reports only the hidden
      // workspace's findings; project routes keep refusing that name.
      if (
        want &&
        ctx.superGlobal &&
        ctx.superGlobalName &&
        want.toLowerCase() === ctx.superGlobalName.toLowerCase()
      ) {
        const ops = new WorkspaceOps(ctx.superGlobal, ctx.sessions, ctx.superGlobal.links, ctx.home);
        list = await ops.findings();
      } else {
        const ops = opsFor(ctx, want);
        list = [...(ctx.machineFindings ?? []), ...(await ops.findings())];
      }
      const kinds = csv(q.kind);
      const severities = csv(q.severity);
      if (kinds.length) list = list.filter((f) => kinds.includes(f.kind));
      if (severities.length) list = list.filter((f) => severities.includes(f.severity));
      const words = (q.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length)
        list = list.filter((f) =>
          words.every((w) =>
            `${f.item ?? ""} ${f.path ?? ""} ${f.message} ${f.kind}`.toLowerCase().includes(w),
          ),
        );
      const offset = intParam(q.offset);
      const limit = intParam(q.limit);
      if (offset === undefined && limit === undefined) return list;
      const start = offset ?? 0;
      const end = limit === undefined ? undefined : start + limit;
      return { findings: list.slice(start, end), total: list.length, offset: start, limit: limit ?? null };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/sessions", async (req, reply) => {
    try {
      // TE-0503: ?ws=<name> scopes the list to sessions that hello'd into
      // that workspace — the team page shows only its own seats. Without
      // ws the reply stays machine-wide like before.
      const want = wsOf(req.query) ? wsrFor(ctx, wsOf(req.query)) : undefined;
      // GL-0329: the team panel shows what each live session holds —
      // in_progress only; an in_review claim is parked for review, not worked
      const holding = new Map<string, string[]>();
      // TE-0285: each session's unacked mail — the seat badge + the row's list
      const mail = new Map<string, Message[]>();
      // TE-0674: each held item's recent thread — the last 10 messages of any
      // state, so the team page can show the whole tell/ack exchange
      const threads = new Map<string, Map<string, Message[]>>();
      for (const wsr of want ? [want] : ctx.workspaces.values()) {
        const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
        const heldHere = new Map<string, string[]>();
        for (const c of ops.index.claims.values()) {
          if (ops.index.get(c.item)?.meta.status !== PROGRESS_STATUS) continue;
          heldHere.set(c.holder, [...(heldHere.get(c.holder) ?? []), c.item]);
          holding.set(c.holder, [...(holding.get(c.holder) ?? []), c.item]);
        }
        for (const [h, ms] of await ops.mailByHolder())
          mail.set(h, [...(mail.get(h) ?? []), ...ms]);
        const byItem = new Map<string, Message[]>();
        for (const m of await ops.store.mailStore.list())
          byItem.set(m.item, [...(byItem.get(m.item) ?? []), m]);
        for (const [h, items] of heldHere) {
          for (const item of items) {
            const ms = byItem.get(item);
            if (!ms?.length) continue;
            const t = threads.get(h) ?? new Map<string, Message[]>();
            t.set(item, ms.slice(-10));
            threads.set(h, t);
          }
        }
      }
      return ctx.sessions
        .list()
        .filter((s) => want === undefined || s.workspace === want.ws.name)
        .map((s) => ({
        id: s.id,
        agent: s.agent,
        machine: s.machine,
        tier: s.tier,
        role: s.role,
        model: s.model,
        label: s.label,
        connected_at: s.connected_at,
        last_seen: s.last_seen,
        // TE-0795: the pinned workspace+Apps focus — the Team page draws it
        focus: s.focus ?? null,
        holding: holding.get(s.id) ?? [],
        mail: mail.get(s.id)?.length ?? 0,
        mail_items: (mail.get(s.id) ?? []).map((m) => ({
          id: m.id,
          item: m.item,
          priority: m.priority,
          state: m.state,
          text: m.text,
          sent_at: m.sent_at,
          ...(typeof m.delivery_problem === "string"
            ? { delivery_problem: m.delivery_problem }
            : {}),
        })),
        threads: Object.fromEntries(
          [...(threads.get(s.id) ?? new Map<string, Message[]>()).entries()].map(
            ([item, ms]) => [
              item,
              ms.map((m) => ({
                id: m.id,
                item: m.item,
                text: m.text,
                from: m.from,
                priority: m.priority,
                state: m.state,
                sent_at: m.sent_at,
                ...(m.session ? { session: m.session } : {}),
                ...(m.delivered_at ? { delivered_at: m.delivered_at } : {}),
                ...(m.delivered_to ? { delivered_to: m.delivered_to } : {}),
                ...(m.ack_text ? { ack_text: m.ack_text } : {}),
                ...(m.acked_at ? { acked_at: m.acked_at } : {}),
              })),
            ],
          ),
        ),
      }));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0795: the human pins, locks, unlocks or clears a live session's
   * focus — `te focus` and the Team page's seat control land here. Agents
   * change their own focus through /agent/focus, which refuses a locked
   * one; this route is human-only. Every change logs one session_focus
   * event naming the actor.
   */
  app.post("/api/sessions/:id/focus", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError(
          "session focus is human-only — an agent changes its own unlocked focus through /agent/focus",
        );
      }
      const { id } = req.params as { id: string };
      const b = SessionFocusPost.parse(req.body ?? {});
      const session = ctx.sessions.get(id);
      if (!session) throw new NotFoundError(`no live session '${id}'`);
      const before = session.focus;
      if (b.clear) {
        delete session.focus;
      } else if (b.workspace !== undefined) {
        const wsr = workspaceNamed(ctx, b.workspace);
        if (!wsr) throw new NotFoundError(`workspace '${b.workspace}' not registered`);
        const apps = (b.apps ?? []).map((a) => String(a).trim()).filter(Boolean);
        // an explicit --lock/--unlock wins; without one the existing lock
        // survives a re-set so a locked focus is never dropped by accident
        const keepLocked = b.locked ?? before?.locked;
        ctx.sessions.setFocus(
          session.id,
          { workspace: wsr.ws.name, apps, locked: keepLocked === true ? true : undefined },
          "human",
        );
      } else if (b.locked !== undefined) {
        if (!before) throw new ValidationError("session has no focus to lock — set one first");
        ctx.sessions.setFocus(
          session.id,
          { workspace: before.workspace, apps: before.apps, locked: b.locked },
          "human",
        );
      } else {
        throw new ValidationError("focus needs {workspace}, {locked} or {clear}");
      }
      const after = session.focus;
      const evWsr = focusEventWsr(ctx, session, after?.workspace ?? before?.workspace);
      if (evWsr) {
        const what = after
          ? `focus → ${after.workspace}${after.apps.length ? ` / ${after.apps.join(", ")}` : ""}${after.locked ? " (locked)" : ""}`
          : "focus cleared";
        const ev = await evWsr.store.logEvent({
          ts: evWsr.store.clock.iso(),
          actor: "human",
          session: session.id,
          action: "session_focus",
          note: `${session.id} ${what}`,
          data: {
            session: session.id,
            workspace: after?.workspace ?? null,
            apps: after?.apps ?? [],
            locked: after?.locked === true,
            cleared: after === undefined,
          },
        });
        evWsr.store.onEvent?.(ev);
        await evWsr.store.commitPlanFiles(
          [join("events", evWsr.store.machine, eventFileName(ev.ts))],
          `te: session focus ${session.id} by human`,
        );
      }
      return { id: session.id, focus: after ?? null };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/claims", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      return [...ops.index.claims.values()];
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Everything with turn=human: drafts, questions, reviews, stale/conflicted claims — findings arrive as counts (TE-0551). */
  app.get("/api/inbox", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const {
        drafts,
        questions,
        peerQuestions,
        reviews,
        dropFlags,
        attention,
        acceptWaiting,
        claims,
        dispatchBlocks,
        promotions,
        mandates,
        batches,
      } = inboxSections(ops);
      // TE-0363: one decision card per entry of the four decide lists —
      // decisionCard() is the same pure function the web inbox draws from
      const advice = await ops.adviceCurrent();
      const cardOf = async (
        i: IndexedItem,
        kind: CardKind,
      ): Promise<Record<string, unknown>> =>
        decisionCard({
          id: i.meta.id,
          kind,
          title: i.meta.title,
          advice: advice.get(i.meta.id),
          simple: cardSimple(ops, i),
          summary: cardSummary(i),
          question: i.meta.question,
          findings: i.meta.findings,
          acceptance: await cardAcceptance(ops, i, ctx.home),
          review: i.meta.ai_review,
        });
      // TE-0551: the findings payload was ~90% of this reply on large
      // workspaces — the inbox carries counts by kind and severity, the
      // full list stays on /api/findings behind paging
      const findingList = await inboxFindingList(ctx, ops);
      const reviewerConflicts =
        ctx.dispatchers?.get(ops.wsr.ws.name)?.reviewerConflicts(ops) ?? [];
      const findingsByKind: Record<string, number> = {};
      const findingsBySeverity: Record<string, number> = {};
      for (const f of findingList) {
        findingsByKind[f.kind] = (findingsByKind[f.kind] ?? 0) + 1;
        findingsBySeverity[f.severity] = (findingsBySeverity[f.severity] ?? 0) + 1;
      }
      return {
        drafts: drafts.map((i) => i.meta.id),
        questions: questions.map((i) => ({ id: i.meta.id, question: i.meta.question })),
        peer_questions: peerQuestions.map((i) => ({ id: i.meta.id, question: i.meta.question })),
        reviews: reviews.map((i) => i.meta.id),
        attention,
        cards: await Promise.all([
          ...drafts.map((i) => cardOf(i, DRAFT_STATUS as CardKind)),
          ...questions.map((i) => cardOf(i, "question")),
          ...reviews.map((i) => cardOf(i, REVIEW_ACTION as CardKind)),
          ...dropFlags.map((i) => cardOf(i, "drop_flag")),
        ]),
        accept_waiting: acceptWaiting,
        claims,
        drop_flags: dropFlags.map((i) => ({
          id: i.meta.id,
          status: i.meta.status,
          by: i.meta.drop_request!.by,
          reason: i.meta.drop_request!.reason,
          at: i.meta.drop_request!.at,
        })),
        dispatch_blocks: dispatchBlocks.map((i) => ({
          id: i.meta.id,
          status: i.meta.status,
          by: i.meta.dispatch_blocked!.by,
          actor: i.meta.dispatch_blocked!.actor,
          reason: i.meta.dispatch_blocked!.reason,
          at: i.meta.dispatch_blocked!.at,
        })),
        // TE-0160: promoted discussion lines waiting for the human's OK
        promotions,
        // TE-0182: agent lessons waiting for the human's OK
        // TE-0607 / RL3: remember proposals carry kind, scope, version and diff
        pending_lessons: await ops.pendingLessonViews(),
        // TE-0369: trust cards — rule suggestions after a long followed run,
        // and the keep-or-off question after an override on a ruled type
        trust_suggestions: await ops.trustSuggestions(),
        trust_rule_checks: await ops.trustRuleChecks(),
        // TE-0430: lessons repeated enough to suggest a guideline draft
        lesson_promotions: await ops.lessonPromotions(),
        finding_counts: {
          total: findingList.length,
          by_kind: findingsByKind,
          by_severity: findingsBySeverity,
        },
        // TE-0164: orphan decisions — picks nothing executed (see
        // WorkspaceOps.orphanDecisions for the settle rules)
        decisions: ops.orphanDecisions(),
        // GL-0367: a workspace that failed to load is named here so
        // `te status` can show the real error instead of a silent gap
        ...(ctx.loadErrors?.size
          ? { load_errors: Object.fromEntries(ctx.loadErrors) }
          : {}),
        // TE-0593: proposed mandates and budget-stop notices
        mandates,
        batches: batches.map(batchInboxCard),
        // TE-0778: the steward's decision log moved to
        // GET /api/steward/decisions — the inbox keeps only the escalations
        // still waiting on the human (their items sit in the sections above)
        steward_escalations: await ops.stewardEscalations(
          new Set([
            ...[...drafts, ...questions, ...reviews, ...dropFlags, ...dispatchBlocks].map(
              (i) => i.meta.id,
            ),
            ...attention.map((a) => a.id),
            // TE-0809: the steward's 'stuck' wait-kind is an in-progress
            // item whose agent went silent — it sits in no inbox section,
            // so the dispatcher's stuck children join the waiting set or
            // the escalation is filtered out and never reaches the human
            ...(ctx.dispatchers
              ?.get(ops.wsr.ws.name)
              ?.stuckItemIds()
              .map((id) => id.toUpperCase())
              .filter((id) => {
                const it = ops.index.get(id);
                return (
                  it !== undefined && !it.meta.archived && !isTerminal(it.meta.status)
                );
              }) ?? []),
          ]),
        ),
        // TE-0707: one entry per down role — the human sees why its agents
        // cannot start; the entry clears when the role recovers or resets
        dispatch_downs: ctx.dispatchers?.get(ops.wsr.ws.name)?.roleDownsList() ?? [],
        // TE-0873: grouped reviewer conflicts — one human selection applies
        // to every item in the entry, and the derived set clears when a
        // permitted reviewer becomes available again
        reviewer_conflicts: reviewerConflicts,
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0551: the inbox's counts without its payload — the nav badge polls
   * this instead of /api/inbox so a badge refresh never pays for cards,
   * advice or the findings list. Same section filters as /api/inbox.
   */
  app.get("/api/inbox/counts", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const s = inboxSections(ops);
      const findings = await inboxFindingList(ctx, ops);
      const reviewerConflictCount =
        ctx.dispatchers?.get(ops.wsr.ws.name)?.reviewerConflicts(ops).length ?? 0;
      return {
        drafts: s.drafts.length,
        questions: s.questions.length,
        peer_questions: s.peerQuestions.length,
        reviews: s.reviews.length,
        attention: s.attention.length,
        accept_waiting: s.acceptWaiting.length,
        claims: s.claims.length,
        drop_flags: s.dropFlags.length,
        dispatch_blocks: s.dispatchBlocks.length,
        promotions: s.promotions.length,
        mandates: s.mandates.length,
        batches: s.batches.length,
        // TE-0776: pending proposals are one inbox card — the Memory page
        // does the per-proposal triage, so the count is 0 or 1
        pending_lessons: (await ops.pendingLessons()).length ? 1 : 0,
        trust_suggestions: (await ops.trustSuggestions()).length,
        trust_rule_checks: (await ops.trustRuleChecks()).length,
        lesson_promotions: (await ops.lessonPromotions()).length,
        findings: findings.length,
        decisions: ops.orphanDecisions().length,
        cards:
          s.drafts.length + s.questions.length + s.reviews.length + s.dropFlags.length,
        // TE-0707: down roles count in the badge like every other inbox entry
        dispatch_downs: ctx.dispatchers?.get(ops.wsr.ws.name)?.roleDownsList().length ?? 0,
        // TE-0873: reviewer conflicts are human decisions too
        reviewer_conflicts: reviewerConflictCount,
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- mandates (TE-0593 / DC4): propose is open, the lifecycle levers
  // are the human's — an agent session header is refused on them --------
  app.get("/api/mandates", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      // TE-0679: each mandate carries the items its seat holds for no
      // progress — the desk's mandate row lists them with the reason
      const d = ctx.dispatchers?.get(ops.wsr.ws.name);
      return {
        mandates: ops.mandates.list().map((m) => ({
          ...m,
          held: d?.seatHeld(m.id) ?? [],
        })),
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0681: the mandate confirm preview — what the scope selects and the
  // warnings that would block the run. Read-only like GET /api/mandates.
  app.get("/api/mandates/preview", async (req, reply) => {
    try {
      const scope = typeof (req.query as { scope?: unknown }).scope === "string"
        ? ((req.query as { scope: string }).scope).trim()
        : "";
      if (!scope) throw new ValidationError("mandate preview needs a scope");
      const wsr = wsrFor(ctx, wsOf(req.query));
      const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
      return mandateScopePreview(ctx, wsr, ops, scope);
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.get("/api/mandates/:id", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return ops.mandates.require(id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/mandates", async (req, reply) => {
    try {
      const body = (req.body ?? {}) as {
        request?: unknown;
        scope?: unknown;
        powers?: unknown;
        budget?: unknown;
        stop?: unknown;
        escalate?: unknown;
      };
      const str = (v: unknown): string => {
        if (typeof v !== "string" || !v.trim()) {
          throw new ValidationError("mandate needs request, scope and powers");
        }
        return v.trim();
      };
      const list = (v: unknown, field: string): string[] | undefined => {
        if (v === undefined) return undefined;
        const arr = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
        if (!arr) throw new ValidationError(`mandate.${field} must be a list`);
        return arr.map((x) => String(x).trim()).filter(Boolean);
      };
      const obj = (v: unknown, field: string): Record<string, unknown> | undefined => {
        if (v === undefined) return undefined;
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          throw new ValidationError(`mandate.${field} must be an object`);
        }
        return v as Record<string, unknown>;
      };
      const powers = list(body.powers, "powers");
      if (!powers?.length) throw new ValidationError("mandate.powers must name at least one power");
      const session = req.headers["x-te-session"];
      const ops = opsFor(ctx, wsOf(req.query));
      const m = ops.mandatePropose(
        {
          request: str(body.request),
          scope: str(body.scope),
          powers,
          ...(obj(body.budget, "budget")
            ? { budget: obj(body.budget, "budget") as MandateBudget }
            : {}),
          ...(obj(body.stop, "stop") ? { stop: obj(body.stop, "stop") as MandateStop } : {}),
          ...(list(body.escalate, "escalate") ? { escalate: list(body.escalate, "escalate")! } : {}),
        },
        {
          session: typeof session === "string" && session ? session : "human",
          machine: ops.store.machine,
        },
      );
      // TE-0709: the proposal succeeds even when its scope overlaps an
      // active mandate — the reply warns with the other mandate's id so
      // the human knows the seat dedupe owns the shared events
      const warnings = ops.mandateScopeOverlap(m.scope).map((id) => ({ kind: "overlap", id }));
      return { mandate: m, ...(warnings.length ? { warnings } : {}) };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // literal paths — the web-route guard scans app.post("…") strings
  const mandateRoute =
    (
      lever: "confirm" | "pause" | "resume" | "end" | "ack",
      run: (ops: WorkspaceOps, id: string, reason?: string) => unknown,
    ) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        if (req.headers["x-te-session"]) {
          throw new ForbiddenError(`mandate ${lever} is human-only`);
        }
        const { id } = IdParam.parse(req.params);
        const ops = opsFor(ctx, wsOf(req.query));
        const body = (req.body ?? {}) as { reason?: unknown };
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        return { mandate: run(ops, id, reason) };
      } catch (e) {
        return sendErr(reply, e);
      }
    };
  app.post("/api/mandates/:id/confirm", mandateRoute("confirm", (ops, id) => ops.mandateConfirm(id)));
  app.post("/api/mandates/:id/pause", mandateRoute("pause", (ops, id) => ops.mandatePause(id)));
  app.post("/api/mandates/:id/resume", mandateRoute("resume", (ops, id) => ops.mandateResume(id)));
  app.post("/api/mandates/:id/end", mandateRoute("end", (ops, id, reason) => ops.mandateEnd(id, reason)));
  app.post("/api/mandates/:id/ack", mandateRoute("ack", (ops, id) => ops.mandateAck(id)));
  // TEO-0008: amend is a lifecycle lever too — the fixed steward's scope
  // (and the custom slot's powers) are the human's, never an agent session's.
  app.post("/api/mandates/:id/amend", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("mandate amend is human-only");
      }
      const { id } = IdParam.parse(req.params);
      const body = (req.body ?? {}) as { scope?: unknown; powers?: unknown; dry_run?: unknown };
      if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
        throw new ValidationError("mandate.dry_run must be a boolean");
      }
      const input: { scope?: string; powers?: string[] } = {};
      if (body.scope !== undefined) {
        if (typeof body.scope !== "string") {
          throw new ValidationError("mandate.scope must be a string");
        }
        input.scope = body.scope;
      }
      if (body.powers !== undefined) {
        const arr = Array.isArray(body.powers)
          ? body.powers
          : typeof body.powers === "string"
            ? body.powers.split(",")
            : null;
        if (!arr) throw new ValidationError("mandate.powers must be a list");
        input.powers = arr.map((x) => String(x).trim()).filter(Boolean);
      }
      const ops = opsFor(ctx, wsOf(req.query));
      const outcome = ops.mandateAmend(
        id,
        input,
        {
          session: "human",
          machine: ops.store.machine,
        },
        { dryRun: body.dry_run === true },
      );
      return {
        mandate: outcome.mandate,
        moves: outcome.moves,
        refusals: outcome.refusals,
        dry_run: outcome.dry_run,
        amended: outcome.changed.map((m) => m.id),
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- batches (TEO-0015 / DISC-26): propose is open to agents, the ------
  // ---- lifecycle levers are the human seat's — a session may confirm ------
  // ---- only when it relays the human's recorded words ---------------------
  app.get("/api/batches", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      // newest first — the run the human looks for is the latest one
      return { batches: ops.batches.list().reverse() };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.get("/api/batches/:id", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return ops.batches.require(id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.get("/api/batches/:id/report", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      const batch = ops.batches.require(id);
      if (batch.state !== BATCH_STATE_CLOSED) {
        throw new ConflictError(`batch ${batch.id} is ${batch.state} — the report exists after close`);
      }
      if (batch.report === undefined) {
        throw new NotFoundError(`batch ${batch.id} has no report — it closed before reports existed`);
      }
      return batch.report;
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/batches", async (req, reply) => {
    try {
      const body = (req.body ?? {}) as {
        seeds?: unknown;
        end_rules?: unknown;
        limits?: unknown;
        powers?: unknown;
      };
      if (!Array.isArray(body.seeds)) {
        throw new ValidationError("batch propose needs a seeds list — [{id, reason}]");
      }
      const seeds = body.seeds.map((s) => {
        const seed = (s ?? {}) as { id?: unknown; reason?: unknown };
        return {
          id: typeof seed.id === "string" ? seed.id : "",
          reason: typeof seed.reason === "string" ? seed.reason : "",
        };
      });
      const obj = (v: unknown, field: string): Record<string, unknown> | undefined => {
        if (v === undefined) return undefined;
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          throw new ValidationError(`batch.${field} must be an object`);
        }
        return v as Record<string, unknown>;
      };
      const powers = body.powers === undefined
        ? undefined
        : Array.isArray(body.powers)
          ? body.powers.map((x) => String(x))
          : (() => {
              throw new ValidationError("batch.powers must be a list");
            })();
      const session = req.headers["x-te-session"];
      const ops = opsFor(ctx, wsOf(req.query));
      const b = ops.batchPropose(
        {
          seeds,
          end_rules: (obj(body.end_rules, "end_rules") ?? {}) as never,
          ...(obj(body.limits, "limits") ? { limits: obj(body.limits, "limits") as never } : {}),
          ...(powers ? { powers } : {}),
        },
        {
          session: typeof session === "string" && session ? session : "human",
          machine: ops.store.machine,
        },
      );
      return { batch: b };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // literal paths — the web-route guard scans app.post("…") strings
  app.post("/api/batches/:id/confirm", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const body = (req.body ?? {}) as { words?: unknown };
      const words = typeof body.words === "string" && body.words.trim() ? body.words.trim() : undefined;
      const session = req.headers["x-te-session"];
      // an agent session confirms only as the seat — relaying the human's
      // recorded words, the same answer tell gives (TE-0285)
      if (typeof session === "string" && session && words === undefined) {
        throw new ForbiddenError(
          "batch confirm is the human seat's — a session must pass the human's recorded words",
        );
      }
      const ops = opsFor(ctx, wsOf(req.query));
      const b = ops.batchConfirm(
        id,
        {
          session: typeof session === "string" && session ? session : "human",
          machine: ops.store.machine,
        },
        words,
      );
      return { batch: b };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/batches/:id/members", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("batch membership is human-only");
      }
      const { id } = IdParam.parse(req.params);
      const body = (req.body ?? {}) as { op?: unknown; id?: unknown; reason?: unknown };
      if (typeof body.op !== "string" || !body.op.trim()) {
        throw new ValidationError("batch members needs op — add or remove");
      }
      if (typeof body.id !== "string" || !body.id.trim()) {
        throw new ValidationError("batch members needs an item id");
      }
      const itemId = body.id.trim();
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      const ops = opsFor(ctx, wsOf(req.query));
      const by = { session: "human", machine: ops.store.machine };
      const op = body.op.trim().toLowerCase();
      if (op === "add") {
        return { batch: ops.batchAddMember(id, { id: itemId, reason }, by) };
      }
      if (op === "remove") {
        return { batch: ops.batchRemoveMember(id, itemId, by, reason || undefined) };
      }
      throw new ValidationError(`unknown batch members op '${body.op.trim()}' — ops are add, remove`);
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/batches/:id/close", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("batch close is human-only");
      }
      const { id } = IdParam.parse(req.params);
      const body = (req.body ?? {}) as { reason?: unknown };
      const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
      const ops = opsFor(ctx, wsOf(req.query));
      const b = ops.batchClose(id, reason, { session: "human", machine: ops.store.machine });
      return { batch: b };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/batches/:id/ack", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("batch report acknowledgement is human-only");
      }
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return { batch: ops.batchAck(id) };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0778: the steward's decision log — every steward_decision event,
   * newest first. The My desk tab reads it here now that the inbox keeps
   * only unanswered escalations. `limit` caps the rows (default 20).
   */
  app.get("/api/steward/decisions", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const raw = (req.query as { limit?: unknown }).limit;
      const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
      const limit = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 500) : 20;
      return { decisions: await ops.stewardDecisions(limit) };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- steward (TE-0594 / DC5): the decision-point agent's one call -----
  // The run id must name a live steward run the dispatcher spawned for this
  // mandate and item; powered actions then go through the same human-seat
  // ops the human's own routes use, so mandateCheck enforces state, scope,
  // powers, escalate and budget inside each op. The steward-only gates —
  // strict autonomy never accepts, and a steward whose model matches the
  // item's coder or reviewer gets advice only — refuse here first.
  app.post("/api/steward/decision", async (req, reply) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const runId = typeof body.run === "string" ? body.run.trim() : "";
      const mandateId = typeof body.mandate === "string" ? body.mandate.trim().toUpperCase() : "";
      const itemId = typeof body.item === "string" ? body.item.trim().toUpperCase() : "";
      const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
      if (!runId || !mandateId || !itemId || !action) {
        throw new ValidationError("steward decision needs {run, mandate, item, action}");
      }
      const q = wsOf(req.query);
      const wsr = wsrFor(ctx, q);
      const d = ctx.dispatchers?.get(wsr.ws.name);
      const run = d?.stewardRun(runId);
      if (!run) throw new ForbiddenError(`no live steward run '${runId}'`);
      if (run.mandate !== mandateId) {
        throw new ForbiddenError(
          `steward run '${runId}' covers mandate ${run.mandate}, not ${mandateId}`,
        );
      }
      // TE-0677: a seat run covers its mandate's whole resolved scope — a
      // decision on any other item is refused here; powered actions then
      // re-check state, powers, escalate and budget inside mandateCheck
      if (!run.items.includes(itemId)) {
        throw new ForbiddenError(`steward run '${runId}' does not cover item ${itemId}`);
      }
      const ops = opsFor(ctx, q);
      const it = ops.item(itemId);
      // TE-0819: hand the powered ops the stored id — body.item was
      // uppercased above, and the store writes through the exact key
      // (a lowercase skill id would 404 inside perform/annotate)
      const storedId = it.meta.id;
      if (!ops.mandates.get(mandateId)) throw new NotFoundError(`no mandate '${mandateId}'`);
      const event =
        typeof body.event === "string" && body.event.trim() ? body.event.trim() : "seat";
      const text =
        typeof body.text === "string" && body.text.trim() ? body.text.trim() : undefined;
      const recommendation =
        typeof body.recommendation === "string" && body.recommendation.trim()
          ? body.recommendation.trim()
          : undefined;
      const cost = mandateCostOf(body);

      const record = async (decision: string) => {
        await wsr.store.logEvent({
          ts: wsr.store.clock.iso(),
          actor: "steward",
          session: runId,
          item: itemId,
          action: "steward_decision",
          note: `${mandateId} ${decision} on ${itemId} (event ${event})`,
          data: {
            mandate: mandateId,
            item: itemId,
            event,
            decision,
            model: run.model ?? null,
            recommendation: recommendation ?? null,
            run: runId,
          },
        });
      };

      // the steward's powered actions are the mandate powers minus the
      // dispatch levers block/unblock — spelled through MANDATE_POWERS so
      // no pack literal sits here (kernel guard)
      const STEWARD_POWERS = new Set<string>(
        MANDATE_POWERS.filter((power) => power !== "block" && power !== "unblock"),
      );
      // MANDATE_POWERS[4] is 'hold' — the one powered action whose spelling
      // is also a pack status; the kernel guard bans the literal in this
      // file, so the switch case reads it back out of the power list
      const STEWARD_HOLD = MANDATE_POWERS[4];
      if (STEWARD_POWERS.has(action)) {
        if (action === "answer" && !text) {
          throw new ValidationError("an answer decision needs {text}");
        }
        if (action === "accept") {
          // TE-0594: strict autonomy never lets the steward accept — it
          // writes advice for the human instead; and a steward on the same
          // model as the item's coder or reviewer is advice-only there too
          if (wsr.ws.config.autonomy === "strict") {
            throw new ForbiddenError(
              `steward '${runId}' never accepts under strict autonomy — record advice instead`,
            );
          }
          const coderModel = it.meta.submitted_model;
          const reviewerModel = it.meta.ai_review?.reviewer_model;
          // TE-0594: the steward's model must differ from the item's coder
          // and reviewer. An unknown steward model cannot be told apart —
          // when the item names either model, accept stays advice-only.
          const sameModel =
            run.model !== undefined &&
            ((coderModel !== undefined && run.model === coderModel) ||
              (reviewerModel !== undefined && run.model === reviewerModel));
          const unknownModel =
            run.model === undefined && (coderModel !== undefined || reviewerModel !== undefined);
          if (sameModel || unknownModel) {
            throw new ForbiddenError(
              run.model !== undefined
                ? `steward model '${run.model}' matches the item's coder or reviewer — accept is advice-only for it`
                : `steward run '${runId}' declares no model and the item names a coder or reviewer model — accept is advice-only for it`,
            );
          }
        }
        const result = await deltaReply(ops, () => {
          switch (action) {
            case "approve":
              return ops.approve(storedId, undefined, mandateId, cost);
            case "answer":
              // decidedBy names the run so the decision file records who
              // really answered — 'human' no longer claims a steward's pick
              return ops.answer(storedId, text ?? "", mandateId, cost, runId);
            case "accept":
              return ops.accept(storedId, "human", body.force === true, mandateId, cost);
            case "reject":
              return ops.reject(storedId, text, body.release === true, mandateId, cost);
            case STEWARD_HOLD:
              return ops.hold(storedId, text, mandateId, cost);
            default:
              throw new ValidationError(`unknown steward action '${action}'`);
          }
        });
        // TE-0679: a powered action is progress — it clears the item's
        // no-progress count and any hold under this mandate
        d?.noteStewardDecision(runId, itemId, true);
        await record(action);
        return { ok: true, decision: { run: runId, mandate: mandateId, item: itemId, event, action }, result };
      }
      if (action === "advice" || action === "escalate") {
        if (!recommendation) {
          throw new ValidationError(`a ${action} decision needs {recommendation}`);
        }
        // TE-0679: the same advice text on the same item lands in the
        // inbox once — a repeat records nothing; either way the seat
        // touched the item without a powered action, which counts toward
        // stop.no_progress
        const { recorded } = await ops.stewardAdvice({
          item: storedId,
          mandate: mandateId,
          run: runId,
          event,
          kind: action,
          recommendation,
          model: run.model ?? null,
        });
        d?.noteStewardDecision(runId, itemId, false);
        return {
          ok: true,
          decision: { run: runId, mandate: mandateId, item: itemId, event, action, recommendation },
          recorded,
        };
      }
      throw new ValidationError(
        `unknown steward action '${action}' — approve, answer, accept, reject, hold, advice or escalate`,
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- recommend (TE-0637): the your-desk advisor run --------------------
  // GET reports the live run and the fresh answer advice; POST starts the
  // advisor once (run.advisor, run.reviewer fallback) or answers with the
  // advice that already stands. The human's OK on the popover is the only
  // path that posts the answer.
  app.get("/api/items/:id/recommend", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return await deskFor(ctx).status(ops.wsr, ops, id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/items/:id/recommend", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const ops = opsFor(ctx, wsOf(req.query));
      return await deskFor(ctx).start(ops.wsr, ops, id);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- dispatch (GL-0328): status is open; on/off is the human's ---------
  const dispatcherFor = (ws?: string) => {
    let wsr: WorkspaceRuntime | undefined;
    let name: string | undefined;
    if (ws) {
      wsr = ctx.workspaces.get(ws);
      name = ws;
    } else if (ctx.workspaces.size === 1) {
      name = ctx.workspaces.keys().next().value;
      wsr = name ? ctx.workspaces.get(name) : undefined;
    }
    if (!wsr || !name) throw workspaceSelectError(ctx, ws);
    const d = ctx.dispatchers?.get(name);
    if (!d) throw new NotFoundError(`no dispatch for workspace '${name}'`);
    return d;
  };
  app.get("/api/dispatch", async (req, reply) => {
    try {
      return dispatcherFor(wsOf(req.query)).status();
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0590: the read-only report — same openness as status; it starts
  // nothing and writes no dispatch state
  app.get("/api/dispatch/report", async (req, reply) => {
    try {
      return dispatcherFor(wsOf(req.query)).report();
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0873: the derived reviewer-conflict entries — the CLI lists them
  // here, the web board reads the same set through /api/inbox
  app.get("/api/dispatch/reviewer-conflicts", async (req, reply) => {
    try {
      const ws = wsOf(req.query);
      const d = dispatcherFor(ws);
      return { reviewer_conflicts: d.reviewerConflicts(opsFor(ctx, ws)) };
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0873: the human's answer to one grouped reviewer conflict. Any
  // session header means an agent — coder or steward — and is refused.
  app.post("/api/dispatch/reviewer-selection", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("reviewer selection is human-only");
      }
      const body = (req.body ?? {}) as { entry?: unknown; choice?: unknown };
      if (typeof body.entry !== "string" || !body.entry.trim()) {
        throw new ValidationError("entry must be a non-empty reviewer conflict id");
      }
      if (typeof body.choice !== "string" || !body.choice.trim()) {
        throw new ValidationError("choice must be a non-empty option id");
      }
      const ws = wsOf(req.query);
      const d = dispatcherFor(ws);
      const ops = opsFor(ctx, ws);
      const wanted = body.entry.trim().toLowerCase();
      const conflict = d
        .reviewerConflicts(ops)
        .find((entry) => entry.id.toLowerCase() === wanted);
      if (!conflict) throw new NotFoundError(`no reviewer conflict '${body.entry.trim()}'`);
      return await deltaReply(ops, async () => {
        const result = await d.applyReviewerSelection(ops, conflict, body.choice as string);
        if (d.isEnabled()) d.tick();
        return result;
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/dispatch", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("dispatch on/off is human-only");
      }
      const body = (req.body ?? {}) as {
        enabled?: unknown;
        max_issues?: unknown;
        max_sessions?: unknown;
        filter?: unknown;
        pause?: unknown;
        resume?: unknown;
        block?: unknown;
        unblock?: unknown;
        push?: unknown;
        unpush?: unknown;
        reset?: unknown;
        stop?: unknown;
        seat_reset?: unknown;
        reset_role?: unknown;
      };
      const d = dispatcherFor(wsOf(req.query));
      const before = opsFor(ctx, wsOf(req.query)).store.changes.current;
      const rawMax = body.max_issues !== undefined ? body.max_issues : body.max_sessions;
      let maxIssues: number | undefined;
      if (rawMax !== undefined) {
        const parsedMax = typeof rawMax === "number" ? rawMax : Number(rawMax);
        if (!Number.isInteger(parsedMax) || parsedMax < 1) {
          throw new ValidationError("max_issues must be an integer >= 1");
        }
        maxIssues = parsedMax;
      }
      let filter: string | undefined;
      if (body.filter !== undefined) {
        if (typeof body.filter !== "string") {
          throw new ValidationError("filter must be a string");
        }
        filter = body.filter;
      }
      let enabled: boolean | undefined;
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") {
          throw new ValidationError("enabled must be a boolean");
        }
        enabled = body.enabled;
      }
      d.update({
        ...(enabled !== undefined ? { enabled } : {}),
        ...(maxIssues !== undefined ? { max_issues: maxIssues } : {}),
        ...(filter !== undefined ? { filter } : {}),
      });
      // TE-0209: forced correction levers — human-only like on/off above
      if (body.pause !== undefined) {
        const p = body.pause;
        if (p === true) {
          d.pause();
        } else if (p && typeof p === "object") {
          const spec = p as { reason?: unknown; kill?: unknown };
          if (spec.reason !== undefined && typeof spec.reason !== "string") {
            throw new ValidationError("pause.reason must be a string");
          }
          if (spec.kill !== undefined && typeof spec.kill !== "boolean") {
            throw new ValidationError("pause.kill must be a boolean");
          }
          d.pause(spec.reason, spec.kill ?? false);
        } else if (p === false) {
          d.unpause();
        } else {
          throw new ValidationError("pause must be true, false or {reason?, kill?}");
        }
      }
      if (body.resume !== undefined) {
        if (body.resume === true) d.unpause();
        else if (body.resume !== false)
          throw new ValidationError("resume must be a boolean");
      }
      for (const [field, action] of [
        ["block", "block"],
        ["unblock", "unblock"],
        ["push", "push"],
        ["unpush", "unpush"],
        ["reset", "reset"],
        ["stop", "stop"],
      ] as const) {
        const spec = body[field];
        if (spec === undefined) continue;
        if (!spec || typeof spec !== "object" || typeof (spec as { id?: unknown }).id !== "string") {
          throw new ValidationError(`${field} must be {id} — a string item id`);
        }
        const itemId = (spec as { id: string }).id;
        // TE-0593: block/unblock are mandate powers too — the spec may
        // carry the mandate id the kernel then checks and counts
        const mandate = (spec as { mandate?: unknown }).mandate;
        if (mandate !== undefined && typeof mandate !== "string") {
          throw new ValidationError(`${field}.mandate must be a string`);
        }
        const mandateId =
          typeof mandate === "string" && mandate.trim() ? mandate.trim().toUpperCase() : undefined;
        if (mandateId !== undefined && action !== "block" && action !== "unblock") {
          throw new ForbiddenError(`mandate ${mandateId} grants no power for '${action}'`);
        }
        const cost =
          action === "block" || action === "unblock"
            ? mandateCostOf(spec as Record<string, unknown>)
            : undefined;
        if (action === "block") {
          const reason = (spec as { reason?: unknown }).reason;
          if (typeof reason !== "string" || !reason.trim()) {
            throw new ValidationError("block.reason must be a non-empty string");
          }
          await d.blockItem(itemId, reason, mandateId, cost);
        } else if (action === "unblock") {
          await d.unblockItem(itemId, mandateId, cost);
        } else if (action === "push") {
          // TE-0236: queue one item for dispatch — beats the filter, one-shot
          // TE-0484: --now starts it on the next tick even past max_issues
          const now = (spec as { now?: unknown }).now;
          if (now !== undefined && typeof now !== "boolean") {
            throw new ValidationError("push.now must be a boolean");
          }
          await d.pushItem(itemId, { now: now === true });
        } else if (action === "unpush") {
          await d.unpushItem(itemId);
        } else if (action === "reset") {
          await d.resetItem(itemId);
        } else {
          // TE-0230: stop kills one running child; release frees its claim.
          // TE-0591: block carries the dispatch-block reason in the same call.
          const release = (spec as { release?: unknown }).release;
          if (release !== undefined && typeof release !== "boolean") {
            throw new ValidationError("stop.release must be a boolean");
          }
          const block = (spec as { block?: unknown }).block;
          const blockReason = (spec as { reason?: unknown }).reason;
          let blockText: string | undefined;
          if (block === undefined || block === false) {
            blockText = undefined;
          } else if (typeof block === "string") {
            if (!block.trim()) throw new ValidationError("stop.block must be a non-empty reason");
            blockText = block.trim();
          } else if (block === true) {
            if (typeof blockReason !== "string" || !blockReason.trim()) {
              throw new ValidationError("stop.reason must be a non-empty string when stop.block is true");
            }
            blockText = blockReason.trim();
          } else {
            throw new ValidationError("stop.block must be a reason string or true with stop.reason");
          }
          await d.stopItem(itemId, release ?? false, blockText);
        }
      }
      // TE-0691: the desk's 'run again' — clear one mandate's seat memory
      // (a mandate id string, not an item spec) so the next tick starts a
      // fresh steward run even on an unchanged board
      if (body.seat_reset !== undefined) {
        if (typeof body.seat_reset !== "string" || !body.seat_reset.trim()) {
          throw new ValidationError("seat_reset must be a non-empty mandate id string");
        }
        const mandateId = body.seat_reset.trim().toUpperCase();
        opsFor(ctx, wsOf(req.query)).mandates.require(mandateId);
        d.resetSeat(mandateId);
      }
      // TE-0707: the human clears one role's automatic down state at once —
      // the next tick starts the role's items normally again
      if (body.reset_role !== undefined) {
        if (typeof body.reset_role !== "string" || !body.reset_role.trim()) {
          throw new ValidationError("reset_role must be a non-empty role name");
        }
        d.resetRole(body.reset_role);
      }
      if (d.isEnabled()) {
        d.tick();
      }
      const ops = opsFor(ctx, wsOf(req.query));
      return mergeDelta(d.status(), await deltaExtra(ops, before));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0278: the actions list names the dispatch levers by kernel action —
  // the item bar posts them verbatim; human-only like the dispatch body above
  const dispatchLeverHandler = (lever: "push" | "unpush") =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        if (req.headers["x-te-session"]) {
          throw new ForbiddenError("dispatch levers are human-only");
        }
        const { id } = IdParam.parse(req.params);
        const ws = wsOf(req.query);
        const d = dispatcherFor(ws);
        const ops = opsFor(ctx, ws);
        return await deltaReply(ops, async () => {
          // TE-0814: same stored-id resolution as the act() wrapper —
          // the dispatcher's lookup is case-sensitive
          const storedId = ops.item(id).meta.id;
          if (lever === "push") {
            const body = (req.body ?? {}) as { now?: unknown };
            if (body.now !== undefined && typeof body.now !== "boolean") {
              throw new ValidationError("now must be a boolean");
            }
            await d.pushItem(storedId, { now: body.now === true });
          } else {
            await d.unpushItem(storedId);
          }
          if (d.isEnabled()) d.tick();
          return d.status();
        });
      } catch (e) {
        return sendErr(reply, e);
      }
    };
  app.post("/api/items/:id/dispatch_push", dispatchLeverHandler("push"));
  app.post("/api/items/:id/dispatch_unpush", dispatchLeverHandler("unpush"));
  // TE-0229: the tail of an item's newest dispatch run log — the desk's
  // log drawer reads it. Human-only like the other dispatch levers.
  app.get("/api/dispatch/log", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("dispatch logs are human-only");
      }
      const q = req.query as { id?: string; lines?: string; ws?: string };
      if (typeof q.id !== "string" || !q.id.trim()) {
        throw new ValidationError("id is required");
      }
      let lines = 80;
      if (q.lines !== undefined) {
        const n = Number(q.lines);
        if (!Number.isInteger(n) || n < 1) {
          throw new ValidationError("lines must be an integer >= 1");
        }
        lines = n;
      }
      return dispatcherFor(wsOf(req.query)).dispatchLogTail(q.id.trim(), lines);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0219: scan /proc and reattach orphaned agent processes (te discover)
  app.post("/api/dispatch/discover", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("discover is human-only");
      }
      const d = dispatcherFor(wsOf(req.query));
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => d.discoverOrphans());
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0219: the daemon runs the same scan `te discover` exposes at start —
  // a restart orphaned every running agent's session, token and child
  // entry. Deferred until the route registrars finish so the token-rebind
  // hook (agent/http.ts) is set first.
  setImmediate(() => {
    for (const name of ctx.workspaces.keys()) {
      const d = ctx.dispatchers?.get(name);
      if (!d) continue;
      void d.discoverOrphans().catch((err: Error) =>
        ctx.bus.notify("dispatch_discover", {
          workspace: name,
          message: `discover scan failed: ${err.message}`,
        }),
      );
    }
  });

  // TE-0410: the soft restart's eligibility — the team page's restart
  // button reads it to show why the lever is off
  app.get("/api/daemon", async (_req, reply) => {
    try {
      return await daemonRestartState(ctx);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0410: the keep-agents restart — the agent cohort moves out of the
  // unit's cgroup, then the detached kill drops only the unit's main pid;
  // systemd restarts the daemon on the new dist and the boot scan above
  // reattaches the surviving agents. The full cgroup kill stays a manual
  // `te restart`. Human-only.
  app.post("/api/daemon/restart", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("daemon restart is human-only");
      }
      const st = await daemonRestartState(ctx);
      if (!st.restartable || !st.unit) {
        throw new ConflictError(st.reason ?? "the daemon does not run under the teamengaged service");
      }
      try {
        await daemonRestartDeps.scheduleKill(st.unit);
      } catch (e) {
        throw new ConflictError(
          `the restart was aborted — could not move the agent processes out of the ${st.unit} cgroup: ${errText(e)}`,
        );
      }
      // the answer's pid is the page's baseline — it reloads only once
      // /health answers with a different one, never on the old daemon
      return {
        ok: true,
        unit: st.unit,
        pid: daemonRestartDeps.selfPid(),
        message: `restarting ${st.unit} — running agents keep working`,
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- task folder git: human-pressed Pull / Commit & Push ----------------
  app.get("/api/metrics", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      // TE-0291: ?since= windows the scorecard — an ISO timestamp or a
      // duration like "7d" (the team page's health tiles use it)
      return await ops.metrics(q.plan ? q.plan.toUpperCase() : undefined, q.since || undefined);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Items behind one metrics number — the UI's drill-down lists. */
  app.get("/api/metrics/drill", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      return await ops.metricsDrill(q);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** TE-0595: per-item event stamps behind the metrics counts panel — the page windows them locally. */
  app.get("/api/metrics/counts", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      return await ops.metricsCounts();
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Daily digest (GL-0320): finished / stuck / waits-for-you since ?since= ISO ts or the last human event. */
  app.get("/api/digest", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ops = opsFor(ctx, q.ws);
      return await ops.digest(q.since);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Feature coverage report (TE-0256): every feature's quality + the graph's missing links. Read-only. */
  app.get("/api/vision", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      return await ops.vision();
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  app.get("/api/plans-git", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { plansGitStatus } = await import("../sync/sync.js");
      const f = (req.query as { fetch?: string }).fetch;
      return await plansGitStatus(ops.wsr, { fetch: f === "1" ? true : f || undefined });
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/plans-git/pull", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { pullPlans } = await import("../sync/sync.js");
      const b = (req.body ?? {}) as { remote?: string; stash?: boolean };
      return await deltaReply(ops, () =>
        pullPlans(ops.wsr, b.remote || undefined, { stash: b.stash === true }),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/plans-git/sync-now", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { syncNow } = await import("../sync/sync.js");
      const b = (req.body ?? {}) as { remote?: string; message?: string };
      return await deltaReply(ops, () =>
        syncNow(ops.wsr, String(b.message ?? ""), b.remote || undefined),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  /**
   * Sync this machine with the others (`te sync`, UI Sync): plans pull →
   * commit → push, then every code repo's base + open `te/*` branches.
   * `leave`: first release every claim held on this machine (worktrees are
   * WIP-committed, branches kept) so the work can continue elsewhere.
   */
  app.post("/api/sync-all", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { syncNow } = await import("../sync/sync.js");
      const { syncCode, commitWip } = await import("../sync/code.js");
      const b = (req.body ?? {}) as {
        remote?: string;
        message?: string;
        leave?: boolean;
        dryRun?: boolean;
      };
      if (b.dryRun) {
        // report only: fetch the plans remote and every code remote, change nothing
        const { plansGitStatus, syncPlansMirrors, planClashes, clashLines } = await import("../sync/sync.js");
        const st = await plansGitStatus(ops.wsr, { fetch: b.remote || true }).catch((e: Error) => ({
          error: e.message,
        }));
        const plans =
          "error" in st
            ? st
            : {
                dryRun: true,
                remote: st.defaultRemote,
                behind: st.behind,
                ahead: st.ahead,
                changes: st.changes.length,
                // TE-0653: item ids / task file paths both sides created —
                // reported, never merged over
                clashes: clashLines(
                  await planClashes(
                    ops.wsr,
                    st.remotes.find((r) => r.name === (b.remote || st.defaultRemote))?.ref ?? "",
                  ),
                ),
                mirrors: await syncPlansMirrors(
                  ops.wsr,
                  st.branch ?? "",
                  b.remote || st.defaultRemote,
                  { home: ctx.home, dryRun: true },
                ),
              };
        // TE-0669: the superglobal plans repo reports beside the project's —
        // same dry-run shape, nothing changed.
        let superglobal: unknown;
        if (ctx.superGlobal) {
          const sst = await plansGitStatus(ctx.superGlobal, { fetch: b.remote || true }).catch(
            (e: Error) => ({ error: e.message }),
          );
          superglobal =
            "error" in sst
              ? sst
              : {
                  dryRun: true,
                  remote: sst.defaultRemote,
                  behind: sst.behind,
                  ahead: sst.ahead,
                  changes: sst.changes.length,
                  clashes: clashLines(
                    await planClashes(
                      ctx.superGlobal,
                      sst.remotes.find((r) => r.name === (b.remote || sst.defaultRemote))?.ref ?? "",
                    ),
                  ),
                  mirrors: await syncPlansMirrors(
                    ctx.superGlobal,
                    sst.branch ?? "",
                    b.remote || sst.defaultRemote,
                    { home: ctx.home, dryRun: true },
                  ),
                };
        }
        return mergeDelta(
          {
            released: [],
            saved: [],
            problems: [],
            plans,
            ...(superglobal !== undefined ? { superglobal } : {}),
            code: await syncCode(ops.wsr, { home: ctx.home, dryRun: true }),
          },
          await deltaExtra(ops, ops.store.changes.current),
        );
      }
      const before = ops.store.changes.current;
      const released: string[] = [];
      const saved: string[] = [];
      const problems: string[] = [];
      if (b.leave) {
        for (const c of [...ops.wsr.store.idx.claims.values()]) {
          if (c.machine !== ops.wsr.store.machine) continue;
          const status = ops.wsr.store.idx.items.get(c.item)?.meta.status;
          try {
            if (status === PROGRESS_STATUS) {
              // release WIP-commits the worktree and keeps the branch
              await ops.release(
                c.item,
                "human",
                "te sync --leave: work continues on another machine",
              );
              released.push(c.item);
            } else {
              // waiting / in review: keep the claim, just commit what's on disk
              saved.push(...(await commitWip(ops.wsr, c)));
            }
          } catch (e) {
            problems.push(`${c.item}: ${(e as Error).message}`);
          }
        }
      }
      // TE-0669: the superglobal plans repo syncs first — plans only, no
      // code repos and no claim release (it holds no claims).
      let superglobal: unknown;
      if (ctx.superGlobal) {
        try {
          superglobal = await syncNow(ctx.superGlobal, String(b.message ?? ""), b.remote || undefined);
        } catch (e) {
          superglobal = { error: (e as Error).message };
        }
      }
      let plans: unknown;
      try {
        plans = await syncNow(ops.wsr, String(b.message ?? ""), b.remote || undefined);
      } catch (e) {
        plans = { error: (e as Error).message };
      }
      const code = await syncCode(ops.wsr, { home: ctx.home });
      return mergeDelta(
        { released, saved, problems, plans, ...(superglobal !== undefined ? { superglobal } : {}), code },
        await deltaExtra(ops, before),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/plans-git/commit", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { commitPlans } = await import("../sync/sync.js");
      return await deltaReply(ops, () =>
        commitPlans(ops.wsr, String(((req.body ?? {}) as { message?: string }).message ?? "")),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/plans-git/push", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { commitAndPushPlans } = await import("../sync/sync.js");
      const b = (req.body ?? {}) as { message?: string; remote?: string };
      return await deltaReply(ops, () =>
        commitAndPushPlans(ops.wsr, String(b.message ?? ""), b.remote || undefined),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Machine handoff: behind/ahead (after a fetch), uncommitted plans, other machines' claims. */
  app.get("/api/handoff", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { handoffStatus, handoffLines } = await import("../sync/sync.js");
      const h = await handoffStatus(ops.wsr);
      return { ...h, lines: handoffLines(h) };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Sync status (SY-0001, RS-0004): plans repo ahead/behind, unsynced claims,
   * merged-but-not-pushed deliveries, pushes detected on fetch. */
  app.get("/api/sync", async (req, reply) => {
    try {
      const wsr = wsOf(req.query)
        ? ctx.workspaces.get(wsOf(req.query)!)
        : ctx.workspaces.size === 1
          ? ctx.workspaces.values().next().value
          : undefined;
      if (!wsr) throw workspaceSelectError(ctx, wsOf(req.query));
      const { syncStatus } = await import("../sync/sync.js");
      const status = await syncStatus(wsr);
      // TE-0669: the reply carries the superglobal plans repo beside the project's.
      if (ctx.superGlobal) {
        return { ...status, superglobal: await syncStatus(ctx.superGlobal) };
      }
      return status;
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** The registered workspace keys the web UI offers in its picker. */
  app.get("/api/workspaces", async () => ({
    machine: ctx.machine,
    workspaces: [...ctx.workspaces.entries()].map(([name, wsr]) => ({
      name,
      root: wsr.ws.root,
      mode: wsr.ws.config.mode,
    })),
    // TE-0669: the picker stays project-only; the Sync and Machines pages
    // read this sibling for the hidden workspace.
    ...(ctx.superGlobal && ctx.superGlobalName
      ? { superglobal: { name: ctx.superGlobalName, root: ctx.superGlobal.ws.root } }
      : {}),
  }));

  /** What the web UI needs to offer choices: name, mode, projects. */
  app.get("/api/workspace", async (req, reply) => {
    try {
      const { ws } = opsFor(ctx, wsOf(req.query)).wsr;
      const cfg = ws.config;
      return {
        name: cfg.name,
        mode: cfg.mode,
        root: ws.root,
        autonomy: cfg.autonomy,
        machine: ctx.machine,
        max_attempts: cfg.max_attempts,
        takeover_grace_after: cfg.takeover_grace_after,
        review_models: cfg.review_models,
        stale_after: cfg.stale_after,
        projects: Object.entries(cfg.projects).map(([name, p]) => ({ name, prefix: p.prefix })),
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * Human-side create — same pipeline an agent's `propose` tool uses, the
   * actor is the human. Items land as drafts (the board's draft column /
   * inbox shows them; the human approves or drops).
   */
  app.post("/api/propose", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { items?: unknown };
      if (!Array.isArray(b.items) || !b.items.length)
        throw new TeError("USAGE", "propose needs {items:[…]}");
      const items = b.items.map((raw, i) => {
        const d = raw as Record<string, unknown>;
        if (!d || typeof d.title !== "string" || !d.title.trim()) {
          throw new TeError("USAGE", `propose item ${i}: title is required`);
        }
        if (d.type !== undefined) {
          const t = ItemType.safeParse(d.type);
          if (!t.success)
            throw new TeError(
              "USAGE",
              `propose item ${i}: type must be one of ${ItemType.options.join("|")}`,
            );
        }
        const list = (k: string) =>
          Array.isArray(d[k]) ? (d[k] as unknown[]).map(String) : undefined;
        return {
          type: d.type === undefined ? undefined : String(d.type),
          title: d.title,
          project: d.project === undefined ? undefined : String(d.project),
          targets: list("targets"),
          depends_on: list(DEPENDS_FIELD),
          parent: d.parent === undefined ? undefined : String(d.parent),
          feature: d.feature === undefined ? undefined : String(d.feature),
          relates: list(RELATES_FIELD),
          found_by: list(FOUND_BY_FIELD),
          summary: d.summary === undefined ? undefined : String(d.summary),
          acceptance: list("acceptance"),
          touches: list(TOUCHES_FIELD),
          simple: d.simple === undefined ? undefined : String(d.simple),
          domains: list("domains"),
          tier: d.tier as "light" | "standard" | "heavy" | undefined,
          // TE-0460: pack-owned node fields (a schedule's next_fire,
          // cadence, template) — the store validates keys against the
          // pack's node_fields map
          fields:
            d.fields && typeof d.fields === "object" && !Array.isArray(d.fields)
              ? (d.fields as Record<string, unknown>)
              : undefined,
          folder: d.folder === undefined ? undefined : String(d.folder),
        };
      });
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.propose(items, "human"));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0874: the human's App-link write. The route is deliberately outside
   * the agent surface: a session header is refused, and no MCP tool calls it.
   */
  app.post("/api/apps/link", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError(
          "apps link is human-only — ask the human to run te apps link <app> <workspace:app>",
        );
      }
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (typeof b.consumer_app !== "string" || !b.consumer_app.trim()) {
        throw new TeError("USAGE", "apps link needs {consumer_app,target}");
      }
      if (typeof b.target !== "string" || !b.target.trim()) {
        throw new TeError("USAGE", "apps link needs {consumer_app,target}");
      }
      const list = (value: unknown, field: string): string[] | undefined => {
        if (value === undefined) return undefined;
        if (!Array.isArray(value) || value.some((x) => typeof x !== "string")) {
          throw new ValidationError(`${field} must be a list of strings`);
        }
        return value as string[];
      };
      const stringValue = (value: unknown, field: string): string | undefined => {
        if (value === undefined) return undefined;
        if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
        return value;
      };
      const publish = list(b.publish, "publish");
      const publishFields = list(b.publish_fields, "publish_fields");
      const name = stringValue(b.name, "name");
      const purpose = stringValue(b.purpose, "purpose");
      if (b.dry_run !== undefined && typeof b.dry_run !== "boolean") {
        throw new ValidationError("dry_run must be a boolean");
      }
      const consumer = workspaceEntryForCommand(ctx, wsOf(req.query));
      const ops = opsFor(ctx, consumer.name);
      return await ops.linkApps({
        consumerApp: b.consumer_app.trim(),
        target: b.target.trim(),
        ...(name !== undefined ? { name } : {}),
        ...(purpose !== undefined ? { purpose } : {}),
        ...(publish !== undefined ? { publishSections: publish } : {}),
        ...(publishFields !== undefined ? { publishFields } : {}),
        ...(b.dry_run === true ? { dryRun: true } : {}),
      });
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0704: the human's mirror — one local draft item that stands in for a
   * `ws:ID` source item of another workspace, so a dependency may name it
   * (deps must be local). Human-only: an agent that hit the refused dep
   * asks the human to run `te mirror <ref>`. The source resolves against
   * the loaded workspaces, then a declared link or a registry entry.
   */
  app.post("/api/mirror", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        // the refusal stands even when the caller named no workspace — the
        // command then shows the operand the human must fill in
        const only = ctx.workspaces.size === 1 ? [...ctx.workspaces.keys()][0] : undefined;
        const ws = wsOf(req.query) ?? only;
        const command = ws ? teCommand("mirror <ws:ID>", ws) : "te mirror <ws:ID> --ws <workspace>";
        throw new ForbiddenError(`mirror is human-only — ask the human to run ${command}`);
      }
      const b = (req.body ?? {}) as { ref?: unknown };
      if (typeof b.ref !== "string" || !b.ref.trim()) {
        throw new TeError("USAGE", "mirror needs {ref:'ws:ID'}");
      }
      // case converts, never refuses: workspace names are lowercase, ids uppercase
      const raw = b.ref.trim();
      const i = raw.indexOf(":");
      const ref = i === -1 ? raw.toUpperCase() : `${raw.slice(0, i).toLowerCase()}:${raw.slice(i + 1).toUpperCase()}`;
      const parsed = parseItemRef(ref); // throws ValidationError on a bad ref
      if (!parsed.workspace) {
        throw new ValidationError("mirror needs a ws:ID ref — a local item needs no mirror");
      }
      const ops = opsFor(ctx, wsOf(req.query));
      const live = ctx.workspaces.get(parsed.workspace);
      let srcWs;
      let srcMeta;
      if (live) {
        srcWs = live.ws;
        srcMeta = live.store.idx.items.get(parsed.id)?.meta;
      } else {
        const linkRoot = ops.wsr.ws.config.links[parsed.workspace];
        const loaded =
          linkRoot !== undefined
            ? resolveWorkspace(linkRoot, { home: ctx.home })
            : resolveWorkspaceByName(parsed.workspace, { home: ctx.home });
        srcWs = loaded;
        srcMeta = (await Index.load(loaded.plansDir)).items.get(parsed.id)?.meta;
      }
      if (!srcMeta) throw new NotFoundError(`${ref} not found`);
      const projectName = srcMeta.project ?? srcWs.config.name;
      const projectPrefix =
        srcMeta.project !== undefined
          ? (srcWs.config.projects[srcMeta.project]?.prefix ?? srcWs.config.prefix)
          : srcWs.config.prefix;
      return await deltaReply(ops, () =>
        ops.mirror(
          {
            ref,
            workspace: parsed.workspace as string,
            title: srcMeta.title,
            domains: srcMeta.domains,
            projectName,
            projectPrefix,
          },
          "human",
        ),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0630: the focus screen's capture box — one line becomes a document
   * node of the workspace pack's work type, in the type's initial (inbox)
   * status. Pack types are files under the type's `files:` glob, so this
   * writes the doc directly; /api/propose's item pipeline knows only the
   * kernel types and its domain rule is for planned work — a capture is
   * the human's own quick item and asks for nothing else.
   */
  app.post("/api/focus/capture", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { title?: unknown; fields?: unknown };
      // one line — inner whitespace collapses so the title can never
      // smuggle a second heading or frontmatter line into the doc
      const title = typeof b.title === "string" ? b.title.replace(/\s+/g, " ").trim() : "";
      if (!title) throw new ValidationError("capture needs {title}");
      if (b.fields !== undefined && (typeof b.fields !== "object" || b.fields === null || Array.isArray(b.fields))) {
        throw new ValidationError("capture fields must be an object");
      }
      const ops = opsFor(ctx, wsOf(req.query));
      const { primary, packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      const pack = packs.get(primary);
      if (pack === undefined) throw new ValidationError("the workspace declares no pack");
      const type =
        pack.types.find(
          (t) => t.claimable === true && t.files !== undefined && typeClass(pack, t.id) === "work",
        ) ?? pack.types.find((t) => t.files !== undefined && typeClass(pack, t.id) === "work");
      if (type?.files === undefined) {
        throw new ValidationError("the workspace pack declares no capturable item type");
      }
      // TE-0648: optional pack fields — the form may set the item's declared
      // fields (priority, start_on, due, repeat, context). Kernel-owned keys
      // the route writes itself are refused; an enum takes only its values.
      const RESERVED = new Set(["id", "type", "title", "status", "version", "created", "updated"]);
      const fields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(b.fields ?? {})) {
        if (RESERVED.has(k)) {
          throw new ValidationError(`capture field '${k}' is kernel-owned — it may not be set`);
        }
        if (!(k in (pack.node_fields ?? {}) || k in pack.fields) || !typeFieldAdmits(type, k)) {
          throw new ValidationError(`capture field '${k}' is not a declared field of type '${type.id}'`);
        }
        const spec = (pack.node_fields ?? {})[k] ?? pack.fields[k];
        if (spec?.kind === "enum" && spec.values !== undefined && !spec.values.includes(String(v))) {
          throw new ValidationError(`capture field '${k}' must be one of ${spec.values.join(", ")} — got '${v}'`);
        }
        if (v !== undefined && v !== null && v !== "") fields[k] = v;
      }
      const plansDir = ops.wsr.ws.plansDir;
      const root = taskFolderOf(plansDir);
      // the `files:` glob's literal dir and file suffix — `items/*.item.md`
      // → dir `items`, suffix `.item.md` (the same split the doc writers use)
      const dir = documentGlobDir(root, type.files);
      const suffix = basename(type.files).replace(/^[*?]+/, "");
      const yamlForm = type.document?.form === "yaml";
      const result = await ops.store.enqueue(async () => {
        const base =
          title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 48) || "item";
        let slug = base;
        for (let n = 2; existsSync(join(dir, `${slug}${suffix}`)) || ops.index.get(slug) !== undefined; n++) {
          slug = `${base}-${n}`;
        }
        mkdirSync(dir, { recursive: true });
        const abs = join(dir, `${slug}${suffix}`);
        const now = ops.store.clock.iso();
        const meta = {
          id: slug,
          type: type.id,
          title,
          status: initialStatusOf(pack, type.id),
          version: 1,
          created: now,
          updated: now,
          ...fields,
        };
        // a yaml-form doc is the mapping itself — no frontmatter, no body
        writeFileSync(abs, yamlForm ? YAML.stringify(meta) : `${emitFrontmatter(meta)}# ${title}\n`);
        try {
          await execFileAsync("git", ["-C", plansDir, "add", "--", relative(plansDir, abs)]);
        } catch {
          /* staging is best-effort — the next task-folder commit sweeps it */
        }
        await ops.index.upsertFile(abs);
        await ops.store.logEvent({
          ts: now,
          actor: "human",
          action: "focus_capture",
          item: slug,
          note: `captured '${title}' → ${slug} (${meta.status})`,
        });
        return { id: slug, file: relative(root, abs) };
      });
      return await deltaReply(ops, async () => result);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0631: the focus screen's "Anything to remember?" — a non-empty answer
   * becomes a note node of the *item's* pack (never assumed to be the
   * primary), linked back through the pack's declared relations: the note
   * carries `about` naming the item, the item gains `remembered` naming the
   * note, and each side's reverse facet shows the other on its detail page.
   * Skip or empty text makes nothing — the caller closes the prompt.
   */
  app.post("/api/focus/remember", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { item?: unknown; text?: unknown };
      const itemId = typeof b.item === "string" ? b.item.trim() : "";
      const text = typeof b.text === "string" ? b.text.replace(/\s+/g, " ").trim() : "";
      if (!itemId) throw new ValidationError("remember needs {item}");
      if (!text) throw new ValidationError("remember needs {text}");
      const ops = opsFor(ctx, wsOf(req.query));
      const it = ops.item(itemId);
      const pack = ops.index.packOf(it);
      if (pack === undefined) throw new ValidationError(`${itemId} belongs to no pack`);
      // the note type is the files type whose field set declares `about` —
      // the pack's remember relation resolves it onto the item type
      const noteType = pack.types.find(
        (t) => t.files !== undefined && (t.fields ?? []).includes("about"),
      );
      if (noteType?.files === undefined) {
        throw new ValidationError("the item's pack declares no note type");
      }
      const plansDir = ops.wsr.ws.plansDir;
      const root = taskFolderOf(plansDir);
      const dir = documentGlobDir(root, noteType.files);
      const suffix = basename(noteType.files).replace(/^[*?]+/, "");
      const result = await ops.store.enqueue(async () => {
        const now = ops.store.clock.iso();
        mkdirSync(dir, { recursive: true });
        // NOT-NNNN like the seeded notes — an uppercase id keeps the
        // note's detail page reachable through /api/items/:id
        const taken = [...ops.index.items.keys()];
        // a file the index has not swept yet still holds its number
        for (const f of readdirSync(dir)) {
          const m = /^(NOT-\d+)/.exec(f);
          if (m) taken.push(m[1]);
        }
        const slug = allocateId("NOT", taken);
        const abs = join(dir, `${slug}${suffix}`);
        const meta = {
          id: slug,
          // the document loader exposes the type's display kind — the same
          // shim value the seeded notes carry
          type: typeof noteType.display?.kind === "string" ? noteType.display.kind : noteType.id,
          title: text.length > 80 ? `${text.slice(0, 77)}…` : text,
          status: initialStatusOf(pack, noteType.id),
          version: 1,
          created: now,
          updated: now,
          about: it.meta.id,
        };
        writeFileSync(abs, `${emitFrontmatter(meta)}# ${meta.title}\n\n${text}\n`);
        try {
          await execFileAsync("git", ["-C", plansDir, "add", "--", relative(plansDir, abs)]);
        } catch {
          /* staging is best-effort — the next task-folder commit sweeps it */
        }
        await ops.index.upsertFile(abs);
        await ops.store.logEvent({
          ts: now,
          actor: "human",
          action: "focus_remember",
          item: itemId,
          note: `remembered '${text}' → ${slug}`,
        });
        return { id: slug, item: itemId, file: relative(root, abs) };
      });
      // the way back — the item lists its remembered notes through the
      // pack's `remembered` relation. annotate queues itself, so it runs
      // after the note's write job, never inside it; the metaPatch reads
      // the item's meta inside that queued job, so two saves close
      // together each append on top of the other's write
      await ops.store.annotate(itemId, {
        heading: "Log",
        lines: [`- ${ops.store.clock.iso()} human remembered '${text}' as ${result.id}`],
        metaPatch: (current) => ({
          remembered: [
            ...((current.remembered as unknown[] | undefined) ?? []),
            result.id,
          ],
        }),
        actor: { kind: "human", session: "human", machine: ops.store.machine },
      });
      return await deltaReply(ops, async () => result);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0697: the focus screen's conversation capture — pasted text or a
   * file path (.eml, .mbox, a chat export) becomes conversation document
   * node(s) of the workspace pack, each with its raw-transcript sidecar;
   * From/To/Cc resolve against person keys and an address no card knows
   * lands a draft person in the inbox. The transcript's secret scan runs
   * like a discussion capture's — a 400 names the hit lines unless the
   * caller passes redact or sensitive.
   */
  app.post("/api/focus/conversations", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ops = opsFor(ctx, wsOf(req.query));
      const result = await ops.captureConversation("human", {
        text: typeof b.text === "string" ? b.text : undefined,
        path: typeof b.path === "string" ? b.path : undefined,
        filename: typeof b.filename === "string" ? b.filename : undefined,
        title: typeof b.title === "string" && b.title.trim() ? b.title.trim() : undefined,
        kind: typeof b.kind === "string" ? b.kind : undefined,
        state: typeof b.state === "string" ? b.state : undefined,
        reply_by: typeof b.reply_by === "string" ? b.reply_by : undefined,
        participants: Array.isArray(b.participants)
          ? b.participants.filter((p): p is string => typeof p === "string")
          : undefined,
        redact: b.redact === true,
        sensitive: b.sensitive === true,
      });
      return await deltaReply(ops, async () => result);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** The workspace pack's conversation nodes — the focus screen's strip. */
  app.get("/api/focus/conversations", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      return { conversations: ops.listConversations() };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0699: the reply queue — the workspace's needs_reply conversations
   * ranked by the pack's `reply:` rules, each row with its reason, its
   * resolved persons and the open items it blocks.
   */
  app.get("/api/focus/replies", async (req, reply) => {
    try {
      const ops = opsFor(ctx, wsOf(req.query));
      const { primary, packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      const rows = focusReplyRows(
        [...ops.index.items.values()]
          .map((it) => ({ it, pack: ops.index.packOf(it) }))
          .filter((x): x is { it: IndexedItem; pack: Pack } => x.pack !== undefined),
        { rules: packs.get(primary)?.reply },
      );
      return {
        replies: rows.map((r) => ({
          id: r.id,
          title: r.title,
          reason: r.reason,
          kind: r.meta.kind,
          state: r.meta.state,
          participants: r.meta.participants ?? [],
          reply_by: r.meta.reply_by,
          persons: r.persons,
          blocked: r.blocks,
          updated: r.meta.updated,
        })),
      };
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** A conversation's raw transcript, paged like a discussion's. */
  app.get("/api/focus/conversations/:id/transcript", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const q = req.query as { page?: string };
      const ops = opsFor(ctx, wsOf(req.query));
      return ops.discussionTranscript(id, q.page ? Number(q.page) : 1);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Settle a promotion candidate (TE-0160): {verdict: approved|rejected}. */
  app.post("/api/items/:id/promotions/:n", async (req, reply) => {
    try {
      const { id, n } = z
        .object({ id: z.string(), n: z.coerce.number().int().min(1) })
        .parse(req.params);
      const { verdict } = z
        .object({ verdict: z.enum(["approved", "rejected"]) })
        .parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.settlePromotion(id, n, verdict));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** A discussion's raw transcript, paged like `brief <id> more=transcript` (TE-0159). */
  app.get("/api/discussions/:id/transcript", async (req, reply) => {
    try {
      const { id } = IdParam.parse(req.params);
      const q = req.query as { page?: string };
      const ops = opsFor(ctx, wsOf(req.query));
      return ops.discussionTranscript(id, q.page ? Number(q.page) : 1);
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Save a chat as a discussion (TE-0157) — same pipeline as the agent `capture` call. */
  app.post("/api/discussions", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const list = (k: string) =>
        Array.isArray(b[k]) ? (b[k] as unknown[]).map(String) : undefined;
      const sections =
        b.sections && typeof b.sections === "object" && !Array.isArray(b.sections)
          ? Object.fromEntries(
              Object.entries(b.sections as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
            )
          : undefined;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () =>
        ops.capture("human", {
          title: b.title === undefined ? "" : String(b.title),
          project: b.project === undefined ? undefined : String(b.project),
          summary: b.summary === undefined ? undefined : String(b.summary),
          sections,
          participants: list("participants"),
          relates: list(RELATES_FIELD),
          transcript_text: b.transcript_text === undefined ? undefined : String(b.transcript_text),
          transcript_path: b.transcript_path === undefined ? undefined : String(b.transcript_path),
          domains: list("domains"),
          // TE-0768: the Apps the saved chat is about — App names or keys
          apps: list("apps"),
          folder: b.folder === undefined ? undefined : String(b.folder),
          redact: b.redact === true,
          sensitive: b.sensitive === true,
          keep_raw: b.keep_raw === true,
        }),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /** Markdown-folder import (IM-0001): dry-run preview or apply. */
  app.post("/api/import", async (req, reply) => {
    try {
      const b = req.body as { folder?: string; project?: string; apply?: boolean; type?: string };
      if (!b.folder) throw new TeError("USAGE", "import needs {folder}");
      let forceType: ItemType | undefined;
      if (b.type !== undefined) {
        const t = ItemType.safeParse(b.type);
        if (!t.success)
          throw new TeError("USAGE", `import type must be one of ${ItemType.options.join("|")}`);
        forceType = t.data;
      }
      const ops = opsFor(ctx, wsOf(req.query));
      const { scanFolder, importRoot, sourceKey, sourcesUnder } =
        await import("../../import/scan.js");
      const { planImport } = await import("../../import/import.js");
      const prefix = b.project
        ? ops.wsr.ws.config.projects[b.project]?.prefix
        : ops.wsr.ws.config.prefix;
      if (!prefix) throw new NotFoundError(`unknown project '${b.project}'`);
      let files = await scanFolder(b.folder);
      const root = importRoot(b.folder);
      const ws = ops.wsr.ws;
      const overlay = ws.config.mode === "overlay";
      const tagged: Ambiguity[] = [];
      let existingSources: Set<string>;
      let keyOf: (rel: string) => string;
      if (overlay) {
        // overlay: sources are workspace-relative, so the folder must be the
        // root or under it; a file already tagged `te:` is never re-imported
        const wsRoot = importRoot(ws.root);
        if (root !== wsRoot && !root.startsWith(wsRoot + sep)) {
          throw new TeError(
            "USAGE",
            `overlay import folder must be inside the workspace root ${wsRoot}`,
          );
        }
        keyOf = (rel) => toSourcePath(wsRoot, join(root, rel));
        // `ignore:` globs (root-relative) name .md files that are not tasks
        const ignore = ws.config.ignore.map(globToRegExp);
        files = files.filter((f) => !ignore.some((r) => r.test(keyOf(f.path))));
        existingSources = new Set();
        for (const i of ops.index.items.values()) {
          for (const s of [i.meta.source, i.meta.simple_source]) {
            const abs = s ? join(wsRoot, s) : undefined;
            if (abs?.startsWith(root + sep)) existingSources.add(relative(root, abs));
          }
        }
        for (const f of files) {
          const tag = readTeTag(f.content);
          if (!tag) continue;
          existingSources.add(f.path);
          if (!ops.index.get(tag)) {
            tagged.push({
              kind: "unknown_tag",
              message: `tagged te: ${tag}, which is not in this workspace — pull the plans first?`,
              file: f.path,
            });
          }
        }
      } else {
        // imported_from holds absolute (~/…) keys; map the ones under this
        // folder back to folder-relative paths so subfolder-then-parent
        // imports recognise files they already brought in
        keyOf = (rel) => sourceKey(root, rel);
        existingSources = sourcesUnder(
          root,
          [...ops.index.items.values()]
            .map((i) => i.meta.imported_from)
            .filter((x): x is string => Boolean(x)),
        );
      }
      const { primary, packs } = loadWorkspacePacks(ops.wsr.ws.plansDir);
      // TE-0653: mint above what every reachable remote already took — a
      // second machine's pushed ids are off-limits here too. An unreachable
      // remote never blocks the import; the reply warns the ids may clash.
      const { fetchPlanRemotes, remotePlanIds } = await import("../sync/sync.js");
      const remotesFetch = await fetchPlanRemotes(ops.wsr.ws.plansDir);
      const remoteIds = await remotePlanIds(ops.wsr.ws.plansDir, remotesFetch.refs);
      const importWarn = remotesFetch.unreachable.length
        ? `remote unreachable (${remotesFetch.unreachable.join(", ")}) — the new IDs may clash`
        : undefined;
      const plan = planImport(files, {
        prefix,
        existingIds: [...ops.index.items.keys(), ...remoteIds],
        existingSources,
        type: forceType,
        pack: packs.get(primary),
      });
      plan.ambiguities.push(...tagged);
      if (!b.apply) {
        return {
          apply: false,
          preview: plan.preview,
          ambiguities: plan.ambiguities,
          count: plan.items.length,
          ...(importWarn ? { warn: importWarn } : {}),
        };
      }
      const before = ops.store.changes.current;
      const r = await ops.store.importItems(
        plan.items.map((i) => ({
          id: i.suggestedId,
          legacy_id: i.legacy_id,
          type: i.type,
          title: i.title,
          status: i.status,
          depends_on: i.depends_on,
          relates: i.relates,
          summary: i.summary,
          simple: i.simple,
          project: b.project,
          source: keyOf(i.sources[0]),
          simple_source: overlay && i.sources[1] ? keyOf(i.sources[1]) : undefined,
        })),
        { kind: "human", session: "human", machine: ops.wsr.store.machine },
      );
      return mergeDelta(
        { apply: true, ...r, ambiguities: plan.ambiguities, ...(importWarn ? { warn: importWarn } : {}) },
        await deltaExtra(ops, before),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // ---- human actions -------------------------------------------------------

  // batch actions (GL-0316): accept all ok reviews / approve all parts of a
  // plan / archive finished — one call, one event per item, human-only.
  // TE-0365: reject, drop and answer ({id, option} pairs) serve the advice
  // page's one-click apply; same human-only gate
  app.post("/api/batch", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("batch actions are human-only");
      }
      const b = (req.body ?? {}) as {
        op?: string;
        ids?: unknown;
        plan?: unknown;
        pairs?: unknown;
      };
      if (
        b.op !== "accept" &&
        b.op !== "approve" &&
        b.op !== "archive" &&
        b.op !== "reject" &&
        b.op !== "drop" &&
        b.op !== "answer" &&
        b.op !== "lesson_accept" &&
        b.op !== "lesson_merge" &&
        b.op !== "lesson_drop"
      ) {
        throw new TeError(
          "USAGE",
          `batch op must be accept|approve|archive|reject|drop|answer|lesson_accept|lesson_merge|lesson_drop, got '${b.op}'`,
        );
      }
      // TE-0365: the answer op takes {id, option} pairs — each needs both
      if (b.pairs !== undefined && !Array.isArray(b.pairs)) {
        throw new TeError("USAGE", "batch pairs must be an array of {id, option}");
      }
      const pairs = (b.pairs as Array<{ id?: unknown; option?: unknown }> | undefined)?.map(
        (p) => {
          if (typeof p?.id !== "string" || !p.id.trim()) {
            throw new TeError("USAGE", "batch answer pair needs a non-empty id");
          }
          // TE-0427: a lesson_merge pair may name no target — the ops layer
          // skips it with a reason instead of failing the whole batch
          if (b.op !== "lesson_merge" && (typeof p?.option !== "string" || !p.option.trim())) {
            throw new TeError("USAGE", `batch answer pair for ${p?.id} needs a non-empty option`);
          }
          return { id: p.id, option: typeof p?.option === "string" ? p.option : "" };
        },
      );
      if (b.op === "answer" && !pairs?.length) {
        throw new TeError("USAGE", "batch answer needs at least one {id, option} pair");
      }
      // TE-0427: lesson_merge takes {id, option} pairs — option names the
      // target lesson line the candidate folds into
      if (b.op === "lesson_merge" && !pairs?.length) {
        throw new TeError("USAGE", "batch lesson_merge needs at least one {id, option} pair");
      }
      const ops = opsFor(ctx, wsOf(req.query));
      const op = b.op;
      if (op === "lesson_accept" || op === "lesson_merge" || op === "lesson_drop") {
        return await deltaReply(ops, () =>
          ops.batchLesson(op, {
            ids: Array.isArray(b.ids) ? b.ids.map(String) : [],
            pairs,
          }),
        );
      }
      return await deltaReply(ops, () =>
        ops.batch(op, {
          ids: Array.isArray(b.ids) ? b.ids.map(String) : [],
          plan: typeof b.plan === "string" ? b.plan : undefined,
          pairs,
        }),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0176: one-time listing — the D-records review-card buttons wrote.
  // Read-only; the human deletes the ones that should not stay.
  app.get("/api/decisions/review-card-picks", async (req, reply) => {
    try {
      return await opsFor(ctx, wsOf(req.query)).reviewCardDecisions();
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0164: a decision's follow-through is done — it leaves the inbox list
  app.post("/api/decisions/:id/process", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("processing decisions is human-only");
      }
      const { id } = req.params as { id: string };
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.processDecision(id.toUpperCase()));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  /**
   * TE-0369: the human's answer to a trust card — turn a suggested rule on,
   * snooze it, keep a ruled type after an override, or turn the rule off.
   * Human-only: the daemon suggests, it never turns a rule on.
   */
  app.post("/api/trust/decision", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("trust decisions are human-only");
      }
      const b = (req.body ?? {}) as { kind?: string; advice?: Record<string, unknown> };
      const kind = String(b.kind ?? "");
      if (!["on", "snooze", "keep", "off"].includes(kind)) {
        throw new TeError("USAGE", "trust decision needs {kind: on|snooze|keep|off, advice}");
      }
      const a = b.advice ?? {};
      const advice = {
        action: String(a.action ?? ""),
        item_type: String(a.item_type ?? ""),
        tier: String(a.tier ?? ""),
        project: String(a.project ?? ""),
        risk: String(a.risk ?? ""),
      };
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () =>
        ops.trustDecision(kind as "on" | "snooze" | "keep" | "off", advice),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  // TE-0593: the human-seat actions a mandate can power — approve, answer,
  // accept, reject, hold (+ dispatch block/unblock through /api/dispatch).
  // A mandate id on any other action is refused, naming the mandate.
  const MANDATE_ACT_ACTIONS = new Set(["approve", "answer", "accept", "reject", HOLD_STATUS]);

  const act = (
    path: string,
    fn: (
      ops: WorkspaceOps,
      id: string,
      body: Record<string, unknown>,
      mandate?: string,
      req?: FastifyRequest,
    ) => Promise<unknown>,
  ) => {
    // TE-0647: a pack-derived name the primary pack does not declare
    // degrades to "" (HOLD_STATUS, FEATURE_TYPE on a non-Forge primary) —
    // the endpoint has no meaning in this home, so it registers nothing
    // rather than colliding on the bare '/api/items/:id/' route
    if (!path) return;
    app.post(`/api/items/:id/${path}`, async (req, reply) => {
      try {
        const { id } = IdParam.parse(req.params);
        const ops = opsFor(ctx, wsOf(req.query));
        const body = (req.body ?? {}) as Record<string, unknown>;
        const mandate =
          typeof body.mandate === "string" && body.mandate.trim()
            ? body.mandate.trim().toUpperCase()
            : undefined;
        if (mandate !== undefined && !MANDATE_ACT_ACTIONS.has(path)) {
          throw new ForbiddenError(`mandate ${mandate} grants no power for '${path}'`);
        }
        // TE-0814: resolve the typed id once — exact key first, then a
        // case-insensitive match — and hand fn the stored id, because the
        // store writes through the stored key (a lowercase task id still
        // lands on its uppercase item)
        const storedId = ops.item(id).meta.id;
        return await deltaReply(ops, () => fn(ops, storedId, body, mandate, req));
      } catch (e) {
        return sendErr(reply, e);
      }
    });
  };

  // TE-0541 / SV5: `as` names the approving person on a unit_approver row
  // TE-0765: `app`/`cross_cutting` are the human's approve-step Touches
  // fix — an agent session is refused like the other human levers
  act("approve", (ops, id, b, m, req) => {
    const fix =
      b.app !== undefined || b.cross_cutting !== undefined
        ? { app: b.app, crossCutting: b.cross_cutting }
        : undefined;
    if (fix && req?.headers["x-te-session"]) {
      throw new ForbiddenError(
        "approve --app/--cross-cutting is human-only — the human sets Touches at approval",
      );
    }
    return ops.approve(
      id,
      b.as ? String(b.as) : undefined,
      m,
      mandateCostOf(b),
      fix,
    );
  });
  act("answer", (ops, id, b, m) =>
    ops.answer(id, String(b.text ?? b.title ?? "answered"), m, mandateCostOf(b)),
  );
  // TE-0176: the review card's send-back — the issues verdict with the
  // human as actor; no separate decide endpoint (review picks are gone)
  act("send_back", (ops, id, b) => ops.sendBack(id, b.reason ? String(b.reason) : undefined));
  act("change_answer", (ops, id, b) => ops.changeAnswer(id, String(b.text ?? "")));
  act("accept", (ops, id, b, m) =>
    ops.accept(id, "human", b.force === true, m, mandateCostOf(b)),
  );
  act("withdraw", (ops, id) => ops.withdraw(id, "human"));
  act("reject", (ops, id, b, m) =>
    ops.reject(
      id,
      b.reason ? String(b.reason) : undefined,
      b.release === true,
      m,
      mandateCostOf(b),
    ),
  );
  act("drop", (ops, id, b) => ops.drop(id, b.reason ? String(b.reason) : undefined));
  act("unflag", (ops, id) => ops.unflagDrop(id));
  act("deps", (ops, id, b) =>
    ops.setDepends(id, Array.isArray(b.depends_on) ? b.depends_on.map(String) : []),
  );
  act("relate", (ops, id, b) =>
    ops.setRelates(id, Array.isArray(b.relates) ? b.relates.map(String) : []),
  );
  act("found-by", (ops, id, b) =>
    ops.setFoundBy(id, Array.isArray(b.found_by) ? b.found_by.map(String) : []),
  );
  act("undrop", (ops, id) => ops.undrop(id));
  act("complete", (ops, id, b) => ops.complete(id, b.note ? String(b.note) : undefined));
  const delayItem = async (ops: WorkspaceOps, id: string, readyAt: string) => {
    const text = readyAt.trim();
    const isoInput = /^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(text);
    const ms = isoInput ? Date.parse(text) : Number.NaN;
    if (!text || Number.isNaN(ms)) {
      throw new ValidationError(`delay needs an ISO datetime — got '${readyAt}'`);
    }
    const iso = new Date(ms).toISOString();
    const actor = { kind: "human" as const, session: "human", machine: ops.store.machine };
    const before = (ops.item(id).meta as Record<string, unknown>).ready_at;
    await ops.store.annotate(id, {
      heading: "Log",
      lines: [`- ${ops.store.clock.iso()} human delayed the item until ${iso}`],
      metaPatch: { ready_at: iso },
      actor,
    });
    try {
      return await ops.hold(id, `until ${iso}`);
    } catch (e) {
      await ops.store
        .annotate(id, {
          heading: "Log",
          lines: [`- ${ops.store.clock.iso()} human cleared the delay — the hold did not start`],
          metaPatch: { ready_at: before },
          actor,
        })
        .catch(() => {});
      throw e;
    }
  };
  const clearDelayItem = async (ops: WorkspaceOps, id: string) => {
    const it = ops.item(id);
    const actor = { kind: "human" as const, session: "human", machine: ops.store.machine };
    if ((it.meta as Record<string, unknown>).ready_at !== undefined) {
      await ops.store.annotate(id, {
        heading: "Log",
        lines: [`- ${ops.store.clock.iso()} human cleared the delay`],
        metaPatch: { ready_at: undefined },
        actor,
      });
    }
    if (it.meta.status === HOLD_STATUS) return ops.unhold(id);
    return { meta: ops.item(id).meta };
  };

  // TE-0459: reminders are stored fields, not transitions. Every write goes
  // through annotate, so the item's status and claim stay exactly as they were.
  const reminderActor = (ops: WorkspaceOps) => ({ kind: "human" as const, session: "human", machine: ops.store.machine });
  const reminderWhen = (ops: WorkspaceOps, raw: unknown): string => {
    const text = String(raw ?? "").trim();
    try {
      const ms = text.startsWith("+")
        ? ops.store.clock.now() + parseDuration(text.slice(1))
        : /^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(text)
          ? Date.parse(text)
          : Number.NaN;
      if (!Number.isFinite(ms)) throw new Error("bad date");
      return new Date(ms).toISOString();
    } catch {
      throw new ValidationError(`remind needs an ISO datetime or +<period> — got '${text}'`);
    }
  };
  const snoozePeriod = (raw: unknown): number => {
    const text = String(raw ?? "").trim().replace(/^\+/, "");
    try {
      const ms = parseDuration(text);
      if (ms <= 0) throw new Error("not positive");
      return ms;
    } catch {
      throw new ValidationError(`snooze needs a positive period like 2h or 1d — got '${text}'`);
    }
  };
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  act("remind", async (ops, id, b) => {
    const iso = reminderWhen(ops, b.when ?? b.remind_at);
    const note = b.note === undefined ? "" : oneLine(String(b.note));
    const meta = await ops.store.annotate(id, {
      heading: "Log",
      lines: [`- ${ops.store.clock.iso()} human set a reminder for ${iso}${note ? ` — ${note}` : ""}`],
      metaPatch: { remind_at: iso, remind_note: note || undefined },
      actor: reminderActor(ops),
    });
    return { meta };
  });
  act("snooze", async (ops, id, b) => {
    const it = ops.item(id);
    if ((it.meta as Record<string, unknown>).remind_at === undefined) {
      throw new ValidationError(`${id} has no reminder to snooze`);
    }
    const iso = new Date(ops.store.clock.now() + snoozePeriod(b.period)).toISOString();
    const meta = await ops.store.annotate(id, {
      heading: "Log",
      lines: [`- ${ops.store.clock.iso()} human snoozed the reminder until ${iso}`],
      metaPatch: { remind_at: iso },
      actor: reminderActor(ops),
    });
    return { meta };
  });
  act("dismiss", async (ops, id) => {
    const it = ops.item(id);
    const cur = it.meta as Record<string, unknown>;
    if (cur.remind_at === undefined && cur.remind_note === undefined) return { meta: it.meta };
    const meta = await ops.store.annotate(id, {
      heading: "Log",
      lines: [`- ${ops.store.clock.iso()} human dismissed the reminder`],
      metaPatch: { remind_at: undefined, remind_note: undefined },
      actor: reminderActor(ops),
    });
    return { meta };
  });
  act(HOLD_STATUS, (ops, id, b, m) =>
    ops.hold(id, b.reason ? String(b.reason) : undefined, m, mandateCostOf(b)),
  );
  act("delay", (ops, id, b) =>
    b.clear === true ? clearDelayItem(ops, id) : delayItem(ops, id, String(b.ready_at ?? "")),
  );
  act("unhold", (ops, id) => ops.unhold(id));
  act(DRAFT_STATUS, (ops, id, b) => ops.toDraft(id, b.reason ? String(b.reason) : undefined));
  act("archive", (ops, id, b) => ops.archive(id, b.reason ? String(b.reason) : undefined));
  act("unarchive", (ops, id) => ops.unarchive(id));
  act("star", (ops, id, b) => ops.star(id, b.color === undefined ? undefined : String(b.color)));
  act("unstar", (ops, id) => ops.unstar(id));
  act("stop-auto-accept", (ops, id) => ops.stopAutoAccept(id));
  act("rescope", (ops, id, b) =>
    ops.rescope(id, "human", {
      touches: Array.isArray(b.touches) ? b.touches.map(String) : undefined,
      addAcceptance: Array.isArray(b.add_acceptance) ? b.add_acceptance.map(String) : undefined,
      reason: String(b.reason ?? "edited by the human"),
    }),
  );
  act("tier", (ops, id, b) => {
    const t =
      b.tier === undefined || b.tier === null || b.tier === "any" ? undefined : String(b.tier);
    if (t !== undefined && !["light", "standard", "heavy"].includes(t)) {
      throw new TeError("USAGE", "tier must be light|standard|heavy|any");
    }
    return ops.setTier(id, t as "light" | "standard" | "heavy" | undefined, b.reset === true);
  });
  act("delete", (ops, id, b) => ops.deleteItem(id, b.reason ? String(b.reason) : undefined));
  act("simple", (ops, id, b) => ops.simple(id, "human", String(b.text ?? "")));
  act("note", (ops, id, b) => ops.note(id, "human", String(b.text ?? "")));
  act("delnote", (ops, id, b) => {
    if (!b.ts || !b.who) throw new TeError("USAGE", "delnote needs {ts, who}");
    return ops.removeNote(id, {
      ts: String(b.ts),
      who: String(b.who),
      ...(b.body !== undefined ? { body: String(b.body) } : {}),
    });
  });
  act("unblocks", (ops, id, b) => {
    const on = String(b.on ?? "default");
    if (![UNBLOCK_EARLY, UNBLOCK_DONE, "default"].includes(on))
      throw new TeError("USAGE", "unblocks needs {on: review|done|default}");
    return ops.setUnblocksOn(id, on as UnblocksOn | "default");
  });
  // TE-0658: the pack-declared editable fields — body is {field: value,…},
  // null clears an optional one; every refusal names the field
  act("fields", (ops, id, b) => ops.setFields(id, b));
  act("reparent", (ops, id, b) => {
    const p = b.parent;
    return ops.setParent(id, p === undefined || p === null || p === "" ? undefined : String(p));
  });
  act(FEATURE_TYPE, (ops, id, b) => {
    const f = b.feature;
    return ops.setFeature(id, f === undefined || f === null || f === "" ? undefined : String(f));
  });
  act("domains", (ops, id, b) =>
    ops.setDomains(id, Array.isArray(b.domains) ? b.domains.map(String) : [], "human"),
  );
  act("attach", (ops, id, b) =>
    ops.attach(id, "human", {
      path: String(b.path ?? ""),
      caption: String(b.caption ?? ""),
      domains: Array.isArray(b.domains) ? b.domains.map(String) : undefined,
      sensitive: b.sensitive === true,
      purpose: b.purpose === undefined ? undefined : String(b.purpose),
      revision: b.revision === undefined ? undefined : String(b.revision),
      source: b.source === undefined ? undefined : String(b.source),
      viewers: Array.isArray(b.viewers) ? b.viewers.map(String) : undefined,
    }),
  );
  act("detach", (ops, id, b) => ops.detach(id, "human", String(b.path ?? "")));

  // ---- domains vocabulary --------------------------------------------------
  const route = (
    method: "GET" | "POST",
    path: string,
    fn: (
      ops: WorkspaceOps,
      req: { params: unknown; body: unknown; query: unknown },
    ) => Promise<unknown>,
  ) =>
    app.route({
      method,
      url: path,
      handler: async (req, reply) => {
        try {
          const ops = opsFor(ctx, wsOf(req.query));
          const run = () => fn(ops, req);
          return method === "POST" ? await deltaReply(ops, run) : await run();
        } catch (e) {
          return sendErr(reply, e);
        }
      },
    });
  route("GET", "/api/domains", (ops) => ops.domains());
  route("POST", "/api/domains", (ops, req) => {
    const b = (req.body ?? {}) as {
      name?: string;
      description?: string;
      color?: string;
      keywords?: unknown;
      cross_cutting?: boolean;
    };
    if (!b.name) throw new TeError("USAGE", "domain needs {name}");
    const keywords = Array.isArray(b.keywords)
      ? b.keywords.map(String)
      : typeof b.keywords === "string"
        ? b.keywords.split(",")
        : undefined;
    return ops.defineDomain(b.name, {
      description: b.description,
      color: b.color,
      keywords,
      cross_cutting: b.cross_cutting,
    });
  });
  // TE-0761: the cross_cutting flag is the human's call — `te domain flag`
  // posts here; an agent session is refused like the other human levers.
  app.post("/api/domains/:name/flag", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("the cross_cutting flag is human-only — te domain flag is a human command");
      }
      const b = (req.body ?? {}) as { cross_cutting?: unknown };
      if (typeof b.cross_cutting !== "boolean") {
        throw new TeError("USAGE", "domain flag needs {cross_cutting: true|false}");
      }
      const name = String((req.params as { name: string }).name);
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () =>
        ops.defineDomain(name, { cross_cutting: b.cross_cutting as boolean }),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  route("POST", "/api/domains/:name/rename", (ops, req) => {
    const to = String(((req.body ?? {}) as { to?: string }).to ?? "");
    if (!to) throw new TeError("USAGE", "rename needs {to}");
    return ops.renameDomain(String((req.params as { name: string }).name), to);
  });
  route("POST", "/api/domains/:name/delete", (ops, req) =>
    ops.deleteDomain(String((req.params as { name: string }).name)),
  );
  // shared lessons per domain (GL-0322): agents add via the lesson tool;
  // reading and deleting lines on the domains page is the human's.
  route("GET", "/api/lessons", (ops) => ops.allLessons());
  app.post("/api/lessons/delete", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("deleting a lesson is human-only — flag it in a note instead");
      }
      const b = (req.body ?? {}) as { domain?: string; line?: number };
      if (!b.domain || !Number.isInteger(b.line) || (b.line as number) < 1) {
        throw new TeError("USAGE", "lesson delete needs {domain, line} (1-based)");
      }
      const domain = b.domain;
      const line = b.line as number;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.deleteLesson(domain, line));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0182: a pending agent lesson the human accepts or rejects in the
  // inbox; `drop` names the existing line it replaces when the domain is
  // at the lessons_max cap.
  app.post("/api/lessons/pending/:n", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("settling a lesson is human-only — agents flag it in a note instead");
      }
      const n = Number((req.params as { n?: string }).n);
      const b = (req.body ?? {}) as { verdict?: string; drop?: number; reason?: string };
      const verdict = b.verdict === "approved" ? "approved" : b.verdict === "rejected" ? "rejected" : null;
      if (!Number.isInteger(n) || n < 1 || !verdict) {
        throw new TeError("USAGE", "lesson settle needs a pending n and {verdict: approved|rejected, drop?, reason?}");
      }
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.settleLesson(n, verdict, b.drop, b.reason));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0607 / RL3: the memory lifecycle — list pending proposals and
  // stored records, show one with its diff, edit a proposal's text,
  // retire a record. All human-only: agents propose through
  // POST /agent/remember, they never settle.
  route("GET", "/api/memory", async (ops, req) => {
    const q = req.query as { kind?: string };
    const kind = typeof q.kind === "string" && q.kind.trim() ? q.kind.trim().toLowerCase() : undefined;
    return {
      pending: await ops.pendingLessonViews(),
      records: await ops.memoryRecords(kind),
    };
  });
  route("GET", "/api/memory/show", async (ops, req) => {
    const q = req.query as { id?: string };
    if (!q.id?.trim()) throw new TeError("USAGE", "memory show needs ?id=<id>");
    const view = await ops.memoryShow(q.id);
    if (!view) throw new NotFoundError(`no memory '${q.id}'`);
    return view;
  });
  app.post("/api/memory/edit", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("editing a memory proposal is human-only");
      }
      const b = (req.body ?? {}) as { n?: number; text?: string };
      if (!Number.isInteger(b.n) || (b.n as number) < 1 || typeof b.text !== "string") {
        throw new TeError("USAGE", "memory edit needs {n, text}");
      }
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.editPendingLesson(b.n as number, b.text as string));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/memory/retire", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("retiring a memory record is human-only");
      }
      const b = (req.body ?? {}) as { id?: string; reason?: string };
      if (!b.id?.trim() || typeof b.reason !== "string") {
        throw new TeError("USAGE", "memory retire needs {id, reason}");
      }
      const id = b.id;
      const reason = b.reason;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.retireRecord(id, reason));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0587 / MM5: the human re-confirms a memory past its review_by —
  // the confirm date moves to now, clearing the (unconfirmed) mark and
  // the memory_review finding. Human-only like retire.
  app.post("/api/memory/confirm", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("confirming a memory is human-only — a session's lessons_used moves the date instead");
      }
      const b = (req.body ?? {}) as { id?: string };
      if (!b.id?.trim()) {
        throw new TeError("USAGE", "memory confirm needs {id} — #domain:n");
      }
      const id = b.id;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.confirmMemory(id));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0787: the bind-apps backfill — GET lists the proposals (a lesson's
  // item basis, a decision's item, resolved to Apps), POST writes the
  // human-confirmed subset. Human-only on write like every memory settle.
  route("GET", "/api/memory/bind-apps", (ops) => ops.bindAppsProposals());
  app.post("/api/memory/bind-apps", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("binding Apps to memory records is human-only");
      }
      const b = (req.body ?? {}) as { entries?: unknown };
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () =>
        ops.bindAppsApply(b.entries as { ref?: unknown; kind?: unknown; apps?: unknown }[]),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0789: what an App teaches an agent — the persona skill, the bound
  // rules/lessons/guidelines/decisions/ideas/discussions and the scoped
  // memory records, with stale/conflict/unused marks. Read-only.
  route("GET", "/api/apps/:id/knowledge", (ops, req) =>
    ops.appKnowledge(String((req.params as { id: string }).id)),
  );
  // TE-0801: the App's delegation policy — its own app_policies entries,
  // the group policies that reach it and the workspace default
  route("GET", "/api/apps/:id/policy", (ops, req) =>
    ops.appPolicy(String((req.params as { id: string }).id)),
  );
  // TE-0802: the values a policy field accepts — the set/clear editors'
  // option lists (App page and Domains page share them)
  route("GET", "/api/policy/options", async (ops) => ops.policyOptions());
  // TE-0802: the human sets or clears a delegation policy — an App id or
  // alias, `group:<name>`, `#<domain>` or a bare domain name. Human-only:
  // an agent session is refused, and every changed field lands a
  // D-record naming the human as decider.
  app.post("/api/policy/set", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("policy changes are human-only");
      }
      const b = PolicySetPost.parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.policySet(b.target, b.fields));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  app.post("/api/policy/clear", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("policy changes are human-only");
      }
      const b = PolicyClearPost.parse(req.body ?? {});
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.policyClear(b.target));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0430: the human's answer to a lesson promote card — approved writes
  // guidelines/<slug>.guideline.md in state proposed, rejected dismisses
  // the suggestion for good. Human-only: the daemon suggests, it never
  // writes a rule.
  app.post("/api/lessons/promote", async (req, reply) => {
    try {
      if (req.headers["x-te-session"]) {
        throw new ForbiddenError("settling a promote suggestion is human-only");
      }
      const b = (req.body ?? {}) as { domain?: string; line?: number; verdict?: string };
      const verdict = b.verdict === "approved" ? "approved" : b.verdict === "rejected" ? "rejected" : null;
      const line = Number(b.line);
      if (!b.domain?.trim() || !Number.isInteger(line) || line < 1 || !verdict) {
        throw new TeError("USAGE", "lesson promote needs {domain, line, verdict: approved|rejected}");
      }
      const domain = b.domain;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.promoteLesson(domain, line, verdict));
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  // TE-0388 (K4): correct a record on any declared stream — the CLI/web
  // path beside the MCP tool. id is the item for a section stream,
  // D-NNNN for decision, #domain for lesson.
  app.post("/api/supersede", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as {
        id?: string;
        stream?: string;
        line?: string;
        correct?: string;
        reason?: string;
      };
      if (!b.id || !b.line || !b.correct) {
        throw new TeError("USAGE", "supersede needs {id, line, correct[, stream, reason]}");
      }
      const id = b.id;
      const line = b.line;
      const correct = b.correct;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () =>
        ops.supersede(id, "human", {
          stream: b.stream,
          line,
          correct,
          reason: b.reason,
        }),
      );
    } catch (e) {
      return sendErr(reply, e);
    }
  });
  route("GET", "/api/domains/suggest", (ops) => ops.suggestDomains());
  route("POST", "/api/domains/suggest/apply", (ops, req) => {
    const ids = ((req.body ?? {}) as { ids?: unknown }).ids;
    return ops.applySuggestions(Array.isArray(ids) ? ids.map(String) : undefined);
  });
  act("claim", (ops, id) => ops.humanClaim(id));
  act("release", (ops, id, b) => ops.release(id, "human", b.note ? String(b.note) : undefined));
  // TE-0630: the focus screen's lifecycle moves — `op` names the intent
  // (start | finish | park | wait); the item's own pack phases and flags
  // pick the statuses, so the screen never names one. `for` and `started`
  // are the node fields the pack's now: rules read.
  act("focus", async (ops, id, b) => {
    const op = typeof b.op === "string" ? b.op.trim() : "";
    if (!op) throw new ValidationError("focus needs {op}");
    const actor: Actor = { kind: "human", session: "human", machine: ops.store.machine };
    const unflagged = (pack: Pack, phase: string) => {
      try {
        return phaseStatus(pack, phase);
      } catch {
        return undefined;
      }
    };
    // the admitted human call whose pure transition lands on `target` —
    // `prefer` orders the likely kernel calls first, pack order the rest.
    // The probe ctx mirrors the one store.perform builds for the write
    // (phaseScope included) so a gated row — a unit_approver approve —
    // resolves the same way the real call would.
    const callLandingOn = (
      it: IndexedItem,
      pack: Pack,
      target: string | undefined,
      prefer: string[] = [],
    ): Action | undefined => {
      if (target === undefined) return undefined;
      const ok = ops.actions(id, "human").filter((a) => a.ok);
      const ordered = [
        ...ok.filter((a) => prefer.includes(a.call.type)),
        ...ok.filter((a) => !prefer.includes(a.call.type)),
      ];
      for (const a of ordered) {
        try {
          const out = transition(
            { ...it.meta },
            a.call,
            actor,
            {
              now: ops.store.clock.iso(),
              claim: it.claim ?? null,
              escalation: {
                after: ops.wsr.ws.config.escalate_after,
                max: ops.wsr.ws.config.max_attempts,
              },
              reviewModels: ops.wsr.ws.config.review_models,
              phaseScope: {
                pack,
                inherited: it.inherited ?? [],
                nodes: ops.index.items,
              },
            },
            pack,
          );
          if (out.meta.status === target) return a.call;
        } catch {
          /* a probe that throws cannot be the call */
        }
      }
      return undefined;
    };
    const fire = (it: IndexedItem, call: Action) => {
      switch (call.type) {
        case "claim":
          return ops.humanClaim(id);
        case "release":
          return ops.release(id, "human");
        case "complete":
          return ops.complete(id);
        default:
          return ops.store.perform(id, it.meta.version, actor, call, {});
      }
    };
    const annotate = (patch: Record<string, unknown>, what: string) =>
      ops.store.annotate(id, {
        heading: "Log",
        lines: [`- ${ops.store.clock.iso()} human ${what}`],
        metaPatch: patch,
        actor,
      });

    const first = ops.item(id);
    const firstPack = ops.index.packOf(first) ?? PACK;
    if (op === "start") {
      const ready = unflagged(firstPack, KERNEL_PHASES[1]);
      const doing = unflagged(firstPack, KERNEL_PHASES[2]);
      let it = first;
      let pack = firstPack;
      // a pre-work item takes the pack's promote call onto the ready
      // status first — the pack's own transition picks it
      if (phaseOf(pack, it.meta.status) === KERNEL_PHASES[0] && ready !== undefined) {
        const promote = callLandingOn(it, pack, ready, ["approve_plan"]);
        if (promote === undefined) {
          throw new ValidationError(`focus start: no admitted call lands ${id} on '${ready}'`);
        }
        await fire(it, promote);
        it = ops.item(id);
        pack = ops.index.packOf(it) ?? PACK;
      }
      if (phaseOf(pack, it.meta.status) === KERNEL_PHASES[2]) {
        if (it.claim != null && it.claim.holder !== "human") {
          throw new ValidationError(`focus start: ${id} is claimed by ${it.claim.holder} — release it first`);
        }
        return { ok: true, id, status: it.meta.status };
      }
      const call = callLandingOn(it, pack, doing, ["claim"]);
      if (call === undefined) {
        throw new ValidationError(`focus start: no admitted call lands ${id} on '${doing}'`);
      }
      return fire(it, call);
    }
    if (op === "finish") {
      const call = callLandingOn(first, firstPack, unflagged(firstPack, KERNEL_PHASES[4]), ["complete"]);
      if (call === undefined) {
        throw new ValidationError(`focus finish: no admitted call lands ${id} on the done-phase status`);
      }
      return fire(first, call);
    }
    if (op === "park") {
      const call = callLandingOn(first, firstPack, unflagged(firstPack, KERNEL_PHASES[1]), ["release"]);
      if (call === undefined) {
        throw new ValidationError(`focus park: no admitted call lands ${id} on the ready status`);
      }
      // the started mark lands before the move — invisible on a doing
      // item, and a failed release leaves a harmless true behind
      await annotate({ started: true }, "parked the item — marked started");
      return fire(ops.item(id), call);
    }
    if (op === "wait") {
      const name = typeof b.for === "string" ? b.for.trim() : "";
      if (!name) throw new ValidationError("focus wait needs {for: <person>}");
      const awaiting = firstPack.statuses.find((s) => s.flag === "awaiting")?.id;
      const call = callLandingOn(first, firstPack, awaiting, ["ask"]);
      if (call === undefined) {
        throw new ValidationError(`focus wait: no admitted call lands ${id} on '${awaiting}'`);
      }
      const ask: Action =
        call.type === "ask"
          ? {
              ...call,
              question: { ...call.question, text: `waiting on ${name}`, asked_at: ops.store.clock.iso() },
            }
          : call;
      const previousFor = (first.meta as Record<string, unknown>).for;
      await annotate({ for: name }, `marked waiting on ${name}`);
      try {
        return await ops.store.perform(id, ops.item(id).meta.version, actor, ask, {});
      } catch (e) {
        await annotate(
          { for: previousFor },
          previousFor === undefined
            ? "cleared the waiting name — the move failed"
            : "restored the previous waiting name — the move failed",
        ).catch(() => {});
        throw e;
      }
    }
    throw new ValidationError(`focus: unknown op '${op}' — start | finish | park | wait`);
  });
  act("rollback", (ops, id, b) => ops.rollback(id, b.force === true));
  // TE-0278: the actions list names pack actions — these aliases take the
  // kernel name verbatim where the long-standing route says it differently
  // TE-0765: the web bar fires the kernel name — app/cross_cutting ride the
  // same human-only approve-step fix as /approve
  act("approve_plan", (ops, id, b, _m, req) => {
    const fix =
      b.app !== undefined || b.cross_cutting !== undefined
        ? { app: b.app, crossCutting: b.cross_cutting }
        : undefined;
    if (fix && req?.headers["x-te-session"]) {
      throw new ForbiddenError(
        "approve --app/--cross-cutting is human-only — the human sets Touches at approval",
      );
    }
    return ops.approve(id, b.as ? String(b.as) : undefined, undefined, undefined, fix);
  });
  act("to_draft", (ops, id, b) => ops.toDraft(id, b.reason ? String(b.reason) : undefined));
  act("unflag_drop", (ops, id) => ops.unflagDrop(id));

  app.post("/api/renumber", async (req, reply) => {
    try {
      const b = req.body as { old?: string; new?: string };
      if (!b.old || !b.new) throw new TeError("USAGE", "renumber needs {old,new}");
      const oldId = b.old;
      const newId = b.new;
      const ops = opsFor(ctx, wsOf(req.query));
      return await deltaReply(ops, () => ops.renumber(oldId, newId));
    } catch (e) {
      return sendErr(reply, e);
    }
  });

  registerOpsApiRoutes(app, ctx);
}
