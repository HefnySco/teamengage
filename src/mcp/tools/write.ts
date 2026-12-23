import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import type { AgentBinding } from "../server/mcp.js";
import { applySessionFocus, unknownAgentToken } from "../server/mcp.js";
import { LESSON_QUESTION, type WorkspaceOps } from "../../daemon/api/ops.js";
import { okText, errText, errFrom, foldRecordBlock, type ToolResult } from "../format.js";
import {
  correctionBody,
  digestCanonical,
  digestCanonicalOf,
  liveBody,
  liveRecords,
  recordView,
  streamOfSection,
} from "../../core/files/records.js";
import {
  DIGEST_SECTION,
  DIGEST_STREAM,
  HARVEST_SECTION,
  HARVEST_STREAM,
  type DigestFields,
} from "../../core/model/record.js";
import { actorOfSession } from "../../core/model/actor.js";
import type { Session } from "../../core/model/session.js";
import { appendLessonScope, type LessonScope } from "../../core/files/lessons.js";
import { loadApps } from "../../core/ops/apps.js";
import { kebab, loadMachines, sameApp } from "../../core/ops/machine.js";
import {
  ForbiddenError,
  InvalidTransitionError,
  NotFoundError,
  ValidationError,
} from "../../core/model/errors.js";
import { opsFor, needSession, isToolResult, sessionLine, briefReply } from "./read.js";
import { SubmitCost, ReviewFinding } from "../../core/model/item.js";
import { relationContextLines, contextEnvFor } from "../../core/pack/context.js";
import { actionLabel } from "../../core/pack/load.js";
import {
  DRAFT_STATUS,
  READY_STATUS,
  PROGRESS_STATUS,
  REVIEW_STATUS,
  DONE_STATUS,
  HOLD_STATUS,
  DISCUSSION_TYPE,
  CONTAINER_TYPE,
  DEPENDS_FIELD,
  PARENT_FIELD,
  RELATES_FIELD,
  FOUND_BY_FIELD,
  FEATURE_FIELD,
  REVIEW_ACTION,
  HANDOFF_ACTION,
  REVIEW_SECTION,
  HANDOFF_SECTION,
  FINDING_STATE,
  enumOf,
  packValues,
} from "../pack.js";

/**
 * Write tools (DESIGN §7): claim, release, withdraw, log, ask, submit, review, bounce,
 * propose. All mutations go through the store — serialized, CAS-checked,
 * committed.
 */

/**
 * TE-0352: the item fields propose and edit share — one shape, short field
 * names kept. propose adds type/project/simple/sections/checks; edit adds
 * feature/targets/sections/tier(+"any")/checks.
 */
const itemFields = {
  title: z.string().optional(),
  summary: z.string().optional(),
  acceptance: z.array(z.string()).optional(),
  touches: z.array(z.string()).optional(),
  depends_on: z.array(z.string()).optional(),
  parent: z.string().optional(),
  relates: z.array(z.string()).optional(),
  found_by: z.array(z.string()).optional(),
  domains: z.array(z.string()).optional(),
};

/** A finding the reviewer sends (GL-0321) — state/reason are the holder's. */
/** GL-0344: the human's short decision card — problem ≤40 w, recommendation ≤30 w, 2–3 options ≤4 w each. */
/** TE-0177: an over-limit human-facing field warns in the reply — the action stands. */
const warnLines = (r: { warnings?: string[] }) =>
  r.warnings?.length ? "\n" + r.warnings.map((w) => `warn: ${w}`).join("\n") : "";

/** TE-0404: the lesson answer submit and review may carry — 'none' is a legal answer. */
const lessonAnswerSchema = z.object({
  text: z.string(),
  domain: z.string().optional(),
  /** TE-0428: bind the lesson to app/machine ids (comma-separated) — it ranks first in brief for work that touches them */
  apps: z.string().optional(),
  machines: z.string().optional(),
});

/**
 * TE-0428: validate a lesson's app/machine scope against the workspace's
 * apps/*.app.md and machines/*.machine.md ids — an unknown id refuses with
 * the call that lists the known ids. Machine ids kebab-convert like the
 * files do; ids read as comma-separated lists.
 */
const lessonScopeOf = (
  o: WorkspaceOps,
  raw: { apps?: string | string[]; machines?: string | string[] },
): LessonScope | undefined => {
  const ids = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v.join(",") : (v ?? ""))
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const apps = ids(raw.apps);
  const machines = ids(raw.machines).map(kebab);
  if (!apps.length && !machines.length) return undefined;
  const root = o.wsr.ws.root;
  const knownApps = loadApps(root);
  for (const a of apps) {
    if (!knownApps.some((x) => sameApp(x.id, a))) {
      throw new ValidationError(
        `lesson: unknown app '${a}' — 'query type=app' lists the app ids`,
      );
    }
  }
  const knownMachines = loadMachines(root);
  for (const m of machines) {
    if (!knownMachines.some((x) => x.machine?.id === m)) {
      throw new ValidationError(
        `lesson: unknown machine '${m}' — 'te machines' lists the known machines`,
      );
    }
  }
  return {
    ...(apps.length ? { apps } : {}),
    ...(machines.length ? { machines } : {}),
  };
};

/**
 * TE-0404: the harvest question a hard submit or an issues verdict must
 * answer — returns the refusal when due, else the domain to record the
 * answer under (undefined for 'none'/absent). Domain and scope faults
 * refuse early, before the action runs.
 */
const gateLesson = async (
  o: WorkspaceOps,
  id: string,
  lesson: { text: string; domain?: string; apps?: string; machines?: string } | undefined,
  gate: boolean,
  what: string,
): Promise<{ refusal?: ToolResult; domain?: string; scope?: LessonScope }> => {
  if (!lesson?.text?.trim() && gate) {
    return {
      refusal: errText(
        "INVALID_TRANSITION",
        `${what} ${id}: this work needed retries — answer first: ${LESSON_QUESTION} (lesson {text, domain?, apps?, machines?}; 'none' is a legal answer)`,
      ),
    };
  }
  const domain = await o.lessonAnswerDomain(id, lesson);
  return { domain, scope: domain ? lessonScopeOf(o, lesson ?? {}) : undefined };
};

/** TE-0404: record an answered lesson through the same path the `lesson` tool uses. */
const recordLessonAnswer = async (
  o: WorkspaceOps,
  s: Parameters<WorkspaceOps["lesson"]>[0],
  id: string,
  domain: string,
  text: string,
  scope?: LessonScope,
): Promise<string> => {
  const r = await o.lesson(s, domain, appendLessonScope(text.trim(), scope), id);
  // TE-0786: the reply names the Apps the lesson bound by default
  const bound = r.apps?.length ? ` (apps: ${r.apps.join(", ")})` : "";
  return r.merged
    ? `lesson for #${r.domain} already there — refreshed line ${r.merged}${bound}`
    : `lesson #${r.pending} for #${r.domain} waits in the inbox for the human${bound}`;
};

/**
 * Write or replace one digest record on a finished item (TE-0435). The
 * digest is item memory, so overlay mode still writes the item record — never
 * the human's task source. A replacement is a normal TE-0388 correction that
 * quotes the complete live digest line; its corrected value is the new
 * canonical line.
 */
const writeDigest = async (
  o: WorkspaceOps,
  s: Session,
  id: string,
  input: DigestFields,
): Promise<{ warnings: string[]; replaced: boolean }> => {
  id = id.trim().toUpperCase();
  const it = o.index.get(id);
  if (!it) throw new NotFoundError(`item ${id} not found`);
  if (it.meta.status !== DONE_STATUS) {
    throw new InvalidTransitionError(
      `digest ${id}: the item is ${it.meta.status} — only a ${DONE_STATUS} item takes a digest`,
    ).withNext(`digest ${id} after the human accepts it`);
  }
  const nameOf = (session: string) => session.split("@")[0];
  const submitter =
    it.meta.submitted_model ?? (it.claim?.holder ? nameOf(it.claim.holder) : undefined);
  const writer = s.model ?? nameOf(s.id);
  if (submitter && writer === submitter) {
    throw new ForbiddenError(
      `digest: the writer must be a different model — ${writer} submitted this work`,
    );
  }
  const { line, warnings } = digestCanonical(input);
  const harvestSection =
    it.sections.find((x) => x.heading.toLowerCase() === HARVEST_SECTION.toLowerCase())?.body ?? "";
  if (!liveRecords(HARVEST_STREAM, harvestSection, id, o.index.packOf(it)).length) {
    throw new ForbiddenError(
      `digest ${id}: the harvest question is unanswered — harvest ${id} {answer} first ('none' is a legal answer)`,
    );
  }
  const section =
    it.sections.find((x) => x.heading.toLowerCase() === DIGEST_SECTION.toLowerCase())?.body ?? "";
  const liveRecord = liveRecords(DIGEST_STREAM, section, id, o.index.packOf(it)).find(
    (r) => digestCanonicalOf(liveBody(r)) !== undefined,
  );
  const current = liveRecord ? digestCanonicalOf(liveBody(liveRecord)) : undefined;
  const now = o.store.clock.iso();
  const body = liveRecord
    ? correctionBody(current ?? "", line, "replacement digest", s.id, now)
    : line;
  await o.store.annotate(id, {
    heading: DIGEST_SECTION,
    lines: [`- ${body}`],
    log: [`- ${now} ${s.id} ${liveRecord ? "replaced" : "wrote"} the digest`],
    actor: actorOfSession(s),
  });
  return { warnings, replaced: liveRecord !== undefined };
};

/**
 * Record a done item's harvest answer (TE-0486): `none`, or the ref the
 * lesson call returned. A digest write on the item is refused while no
 * harvest record exists, so the answer always precedes the digest.
 */
const writeHarvest = async (
  o: WorkspaceOps,
  s: Session,
  id: string,
  answer: string,
): Promise<string> => {
  id = id.trim().toUpperCase();
  const it = o.index.get(id);
  if (!it) throw new NotFoundError(`item ${id} not found`);
  if (it.meta.status !== DONE_STATUS) {
    throw new InvalidTransitionError(
      `harvest ${id}: the item is ${it.meta.status} — only a ${DONE_STATUS} item takes a harvest answer`,
    ).withNext(`harvest ${id} after the human accepts it`);
  }
  const text = answer.trim();
  if (!text) throw new ValidationError("harvest needs a non-empty answer ('none' is legal)");
  if (/[\r\n]/.test(text)) throw new ValidationError("harvest answer is one line — remove the newline");
  const stored = text.toLowerCase() === "none" ? "none" : text;
  const now = o.store.clock.iso();
  await o.store.annotate(id, {
    heading: HARVEST_SECTION,
    lines: [`- harvest: ${stored}`],
    log: [`- ${now} ${s.id} answered the harvest question: ${stored}`],
    actor: actorOfSession(s),
  });
  return stored;
};

const askHuman = z.object({
  problem: z.string(),
  recommendation: z.string(),
  options: z.array(z.string()).optional(),
});

const reviewFinding = ReviewFinding.pick({ text: true, where: true, severity: true });

/** A machine check of a `## Checks` section (GL-0348). */
const checkInput = z.object({
  name: z.string().min(1),
  repo: z.string().optional(),
  run: z.string().optional(),
  timeout: z.number().int().positive().optional(),
  expect_exit: z.number().int().optional(),
  machine: z.string().optional(),
  app: z.string().optional(),
  artifact_hash: z.string().optional(),
});

type ClaimOutcome = Awaited<ReturnType<WorkspaceOps["claim"]>>;

/** The item pack's display label for an action id — the action id itself when the pack declares none. */
function surfaceAction(o: WorkspaceOps, id: string, action: string): string {
  const it = o.index.get(id);
  return actionLabel(it ? o.index.packOf(it) : undefined, action);
}

/**
 * The claim reply lines (TE-0350): `claimed … holder=`, the work paths,
 * resumed branches, relation context and the overlap/sync warnings —
 * shared by the claim tool and start. `briefTrailer` adds the `brief <id>`
 * pointer the bare claim reply ends with (start inlines the brief instead).
 */
async function claimReplyLines(
  o: WorkspaceOps,
  ctx: DaemonCtx,
  r: ClaimOutcome,
  id: string,
  briefTrailer = true,
): Promise<string[]> {
  const claimVerb = surfaceAction(o, id, "claim");
  const claimLead = claimVerb === "claim" ? "claimed" : claimVerb;
  const lines = [`${claimLead} ${id} v${r.version} holder=${r.claim.holder}`];
  // TE-0801: the effective policy — a bare claim ends at the brief
  // pointer, so the line prints here; start's inlined brief carries it
  if (briefTrailer) {
    const node = o.index.get(r.claim.item);
    const policyLine = node ? await o.policyLineOf(node) : undefined;
    if (policyLine) lines.push(policyLine);
  }
  // TE-0317: the paths the agent must work in (resource → worktree,
  // ssh or folder path) and the pointer to the item's brief
  const paths = Object.entries(r.claim.paths ?? {});
  if (paths.length) {
    lines.push(`paths: ${paths.map(([res, p]) => `${res}=${p}`).join(", ")}`);
  }
  for (const res of r.resumed) lines.push(`resumed ${res.resource} on branch ${res.branch}`);
  // TE-0328 / K-c: a relation's `context: {show, on: [claim]}` prints
  // one line per linked node — the same projection brief shows
  const claimed = o.index.get(r.claim.item);
  if (claimed) {
    lines.push(
      ...relationContextLines(
        contextEnvFor(o.wsr, ctx.home),
        o.index.items,
        claimed,
        "claim",
      ),
    );
  }
  if (briefTrailer) lines.push(`brief ${id}`);
  const warns = [
    ...r.overlap.map((w) => `${w.id} touches ${w.paths.join(", ")}`),
    ...(r.warn ? [r.warn] : []),
  ];
  if (warns.length) lines.push(`warn: ${warns.join("; ")}`);
  return lines;
}

export function registerWriteTools(
  server: McpServer,
  binding: AgentBinding,
  ctx: DaemonCtx,
): void {
  // TE-0392 / K6: the enum lists come off the loaded packs, once per registration
  const values = packValues(ctx);
  const ops = (item?: string): WorkspaceOps | ToolResult => opsFor(binding, ctx, undefined, item);
  const session = () => needSession(binding);

  server.registerTool(
    "claim",
    {
      description:
        `Alias for start {item:"<id>"} (one version): ${values.actions["claim"] ?? "claim"} an item — writes the claim file, ` +
        `locks targets, sets up worktrees/snapshots. Takes over an ${REVIEW_STATUS} item on ` +
        `'issues', or an ${PROGRESS_STATUS} item on a dead holder — same machine.`,
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.claim(id, s);
        return okText((await claimReplyLines(o, ctx, r, id)).join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "start",
    {
      description:
        `One setup call: hello (only with no session), ${values.actions["claim"] ?? "claim"}, brief — one reply. item = an id, ` +
        `or pick = the pool's first for your role (a reviewer does not ${values.actions["claim"] ?? "claim"}).`,
      inputSchema: {
        agent: z.string().optional(),
        workspace: z.string().optional(),
        tier: enumOf(values.tiers).optional(),
        role: enumOf(values.roles).optional(),
        model: z.string().optional(),
        label: z.string().optional(),
        dispatch: z.boolean().optional(),
        adopt: z.boolean().optional(),
        item: z.string().optional(),
        pick: z.boolean().optional(),
        /** TE-0793: pin the session's workspace+Apps focus at start */
        focus: z
          .object({
            workspace: z.string(),
            apps: z.array(z.string()).optional(),
            locked: z.boolean().optional(),
          })
          .optional(),
      },
    },
    async ({ agent, workspace, tier, role, model, label, dispatch, adopt, item, pick, focus }) => {
      try {
        // TE-0004: an agent token that resolved to no session refuses here —
        // retries inside the grace window, a clear error after it. A bound
        // (borrowed) session skips the hello below and claims as itself.
        const tokenBlock = unknownAgentToken(binding, ctx);
        if (tokenBlock) return tokenBlock;
        // TE-0793: a first-call focus names the workspace too — the route
        // resolves before the session (and its focus) exists; on a repeat
        // call the bound workspace wins and focus applies per call
        const o = opsFor(
          binding,
          ctx,
          workspace ?? (binding.session ? undefined : focus?.workspace),
          item,
        );
        if (isToolResult(o)) return o;
        if (item && pick) return errText("USAGE", "start needs item or pick, not both");
        let adopted: string[] = [];
        if (!binding.session) {
          // the hello call of the trio — every gate stays the same (TE-0350)
          if (!agent) return errText("USAGE", 'start needs "agent" when there is no session');
          const h = await o.hello(
            agent, binding.clientPid, tier, role, model, label ?? item, dispatch, undefined, adopt,
          );
          binding.session = h.session;
          adopted = h.resume.map((c) => c.item);
        }
        const s = binding.session;
        const lines = [sessionLine(s, binding)];
        // TE-0793: a focus pinned at start applies before the claim — a
        // locked focus refuses here, before any claim is attempted
        if (focus) {
          const fr = applySessionFocus(binding, ctx, focus);
          if (fr.isError) return fr;
          lines.push(fr.content.map((c) => c.text).join("\n"));
        }
        // TE-0584 / MM2: the approved memories whose audience reaches this
        // session — the same block hello carries, right under the session line
        lines.push(...(await o.memoryBlock(s)));
        let id = item;
        if (!id) {
          if (!pick) return errText("USAGE", "start needs item or pick");
          const first = o.next(1, undefined, s)[0];
          if (!first) return okText([...lines, `nothing ${READY_STATUS}`].join("\n"));
          id = first.meta.id;
        }
        const before = o.index.get(id);
        const held = before?.claim?.holder === s.id;
        // resume (hello adopted the claim or it is already this session's)
        // and takeover (the claim moves an in_review/in_progress item here)
        // put the Handoff and Review sections first
        const lead =
          adopted.includes(id) ||
          held ||
          before?.meta.status === REVIEW_STATUS ||
          before?.meta.status === PROGRESS_STATUS;
        if (s.role !== "reviewer") {
          try {
            if (held) {
              lines.push(
                ...(await claimReplyLines(
                  o, ctx,
                  { claim: before!.claim!, version: before!.meta.version, resumed: [], overlap: [] },
                  id, false,
                )),
              );
            } else {
              lines.push(...(await claimReplyLines(o, ctx, await o.claim(id, s), id, false)));
            }
          } catch (e) {
            // a refused claim still answers with the session line — no brief
            const err = errFrom(e);
            err.content[0].text = `${lines.join("\n")}\n${err.content[0].text}`;
            return err;
          }
        }
        const b = await o.brief(id);
        if (lead) {
          for (const section of b.item.sections) {
            const slug = section.heading.trim().toLowerCase();
            if (slug !== HANDOFF_SECTION && slug !== REVIEW_SECTION) continue;
            let body = section.body.trim();
            const stream = streamOfSection(section.heading.trim(), o.index.packOf(b.item));
            if (stream && body) body = recordView(stream.id, body, id, o.index.packOf(b.item)).trim();
            if (body) lines.push(`${slug}:\n${foldRecordBlock(body, slug, id).join("\n")}`);
          }
        }
        const reply = await briefReply(o, ctx, b, undefined, s);
        lines.push(...reply.lines);
        // TE-0429: start's inlined brief is a send like any other — the
        // lessons it printed count once for this session
        o.noteLessonsShown(reply.lessons, lines.join("\n"), s.id, b.item.meta.id);
        // TE-0356: start's inlined brief is this session's first send — a
        // later brief diffs against it
        ctx.sessions.recordBriefSend(
          s.id,
          b.item.meta.id,
          b.item.meta.version,
          new Map(reply.sections.map((sec) => [sec.name, sec.digest])),
        );
        return okText(lines.join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "release",
    {
      description:
        `${values.actions["release"] ?? "release"} an item you hold — ${REVIEW_STATUS} pulls the submission back to ${PROGRESS_STATUS}, ` +
        `else claim → ${READY_STATUS}. Work kept.`,
      inputSchema: { id: z.string(), note: z.string().optional() },
    },
    async ({ id, note }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        // TE-0352: withdraw folded in — the item status selects the behaviour
        if (o.index.get(id)?.meta.status === REVIEW_STATUS) {
          await o.withdraw(id, s);
          return okText(`withdrew ${id} → ${PROGRESS_STATUS}`);
        }
        await o.release(id, s, note);
        const verb = surfaceAction(o, id, "release");
        return okText(verb === "release" ? `released ${id} → ${READY_STATUS}` : `${verb} ${id} → ${READY_STATUS}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "withdraw",
    {
      description:
        "Alias for release (one version): pull your own submission back to keep working — " +
        `${REVIEW_STATUS} → ${PROGRESS_STATUS}, claim and worktree kept.`,
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.withdraw(id, s);
        return okText(`withdrew ${id} → ${PROGRESS_STATUS}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "log",
    {
      description: "Progress note on a claimed item.",
      inputSchema: { id: z.string(), note: z.string() },
    },
    async ({ id, note }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.log(id, s, note);
        return okText(`logged ${id}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "note",
    {
      description:
        "Append a timestamped note (markdown, STE) to an item's ## Notes — findings; progress " +
        "goes in log.",
      inputSchema: { id: z.string(), text: z.string() },
    },
    async ({ id, text }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.note(id, s, text);
        return okText(`noted ${id} → ${r.path}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "think",
    {
      description:
        "Record a weighed option — {option, verdict: rejected|chosen, reason}. Lands in " +
        "## Thoughts; brief shows rejected ones so the next agent skips " +
        "re-weighing. No claim. ≤40 words each.",
      inputSchema: {
        id: z.string(),
        option: z.string(),
        verdict: z.string(),
        reason: z.string(),
      },
    },
    async ({ id, option, verdict, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.think(id, s, { option, verdict, reason });
        return okText(`recorded on ${id} — ${verdict.trim().toLowerCase()} (→ ${r.path})`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "simple",
    {
      description:
        "Write the item's plain-English version for the human in STE into ## Simple. No claim needed.",
      inputSchema: { id: z.string(), text: z.string() },
    },
    async ({ id, text }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.simple(id, s, text);
        return okText(`simple ${id} → ${r.path}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    HARVEST_STREAM,
    {
      description:
        "Done item's harvest answer — 'none' or a lesson ref; a digest is refused without it. No claim.",
      inputSchema: { id: z.string(), answer: z.string() },
    },
    async ({ id, answer }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const stored = await writeHarvest(o, s, id, answer);
        return okText(`harvest ${id} recorded: ${stored}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "digest",
    {
      description:
        "Done item's memory (five fields). Writer model differs from the submitter; " +
        "a rewrite supersedes; needs a harvest record. No claim.",
      inputSchema: {
        id: z.string(),
        outcome: z.string(),
        decisions: z.string(),
        files: z.string(),
        traps: z.string(),
        proof: z.string(),
      },
    },
    async ({ id, outcome, decisions, files, traps, proof }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await writeDigest(o, s, id, { outcome, decisions, files, traps, proof });
        const warns = r.warnings.length
          ? `\n${r.warnings.map((w) => `warn: ${w}`).join("\n")}`
          : "";
        return okText(
          `digest ${id} ${r.replaced ? "superseded the first digest" : "stored"}${warns}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "supersede",
    {
      description:
        "Correct a wrong record — appends a supersedes entry naming old text + fix + why; " +
        "the old stays marked. stream = record stream (default evidence); " +
        "id = item|D-NNNN|#domain. No claim.",
      inputSchema: {
        id: z.string(),
        stream: z.string().optional(),
        line: z.string(),
        correct: z.string(),
        reason: z.string().optional(),
      },
    },
    async ({ id, stream, line, correct, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.supersede(id, s, { stream, line, correct, reason });
        return okText(`superseded ${stream ?? "evidence"} on ${id}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "conflict",
    {
      description:
        "Mark two decisions opposing — each stores conflicts_with naming the other; " +
        "te validate flags until supersede clears. " +
        "a,b = D-NNNN. No claim.",
      inputSchema: {
        a: z.string(),
        b: z.string(),
      },
    },
    async ({ a, b }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.conflictDecisions(a, b, s);
        return okText(`conflict ${r.decisions[0]} + ${r.decisions[1]}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "attach",
    {
      description:
        "Attach a file to an item's ## Artifacts — copied under .artifacts/ with a captioned line; remove:true drops it. sensitive:true tags !sensitive. purpose/revision/source/viewers add per-link metadata (purpose: reference|revision|approval|source — a label, never an approval). An .artifacts/ path is only referenced — one file can link to many items. No claim. Refused: '..', outside, oversize.",
      inputSchema: {
        id: z.string(),
        path: z.string(),
        caption: z.string().optional(),
        domains: z.array(z.string()).optional(),
        sensitive: z.boolean().optional(),
        purpose: z.string().optional(),
        revision: z.string().optional(),
        source: z.string().optional(),
        viewers: z.array(z.string()).optional(),
        remove: z.boolean().optional(),
      },
    },
    async ({ id, path, caption, domains, sensitive, purpose, revision, source, viewers, remove }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        // TE-0352: detach folded in — remove drops only the ## Artifacts line
        if (remove) {
          await o.detach(id, s, path);
          return okText(`detached .artifacts/${path} from ${id} (file kept)`);
        }
        if (!caption) return errText("USAGE", "attach needs a caption (or remove:true to detach)");
        const r = await o.attach(id, s, { path, caption, domains, sensitive, purpose, revision, source, viewers });
        return okText(
          `attached .artifacts/${r.path} → ${id}${r.already ? " (already attached)" : ""}` +
            (r.warning ? `\nwarning: ${r.warning}` : ""),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "detach",
    {
      description:
        "Alias for attach {remove:true}: remove a line from an item's ## Artifacts " +
        "(file stays). No claim.",
      inputSchema: { id: z.string(), path: z.string() },
    },
    async ({ id, path }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.detach(id, s, path);
        return okText(`detached .artifacts/${path} from ${id} (file kept)`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "ask",
    {
      description:
        `Ask the human. waits_on ids items to wait for; wait_option keeps it.`,
      inputSchema: {
        id: z.string(),
        question: z.string(),
        options: z.array(z.string()).optional(),
        to: z.literal("peer").optional(),
        context: z.string().optional(),
        waits_on: z.array(z.string()).optional(),
        wait_option: z.string().optional(),
      },
    },
    async ({ id, question, options, to, context, waits_on, wait_option }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.ask(id, s, question, options, to, context, waits_on, wait_option);
        return okText(
          (to === "peer" ? `peer question on ${id} — item stays yours` : `waiting ${id}: human's turn`) +
            warnLines(r),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "answer_peer",
    {
      description:
        "Answer another session's peer question — not your own; tier ≥ asker's. Lands in " +
        "## Notes + holder's brief.",
      inputSchema: {
        id: z.string(),
        answer: z.string(),
      },
    },
    async ({ id, answer }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.answerPeer(id, s, answer);
        return okText(`answered peer question on ${id}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "tell",
    {
      description:
        "Alias for mail {action:\"send\"}: queue a message for an item's holder — relay only " +
        "(the human's words); an agent never tells on its own behalf. " +
        "No holder → queued for the next claimer.",
      inputSchema: {
        id: z.string(),
        text: z.string(),
        relay: z.string().optional(),
        priority: z.enum(["normal", "urgent"]).optional(),
      },
    },
    async ({ id, text, relay, priority }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const m = await o.tell(id, s, text, { relay, priority });
        return okText(
          `sent ${m.id} on ${m.item} [${m.priority}] — ${m.session ? `for ${m.session}` : "queued for the next claimer"}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "mail",
    {
      description:
        "Your messages: no action picks up queued mail. send {id, text, relay} relays the " +
        "human's words to the holder. ack {mid, reply} answers a delivered " +
        "message — answer every one.",
      inputSchema: {
        action: z.enum(["send", "ack"]).optional(),
        id: z.string().optional(),
        mid: z.string().optional(),
        text: z.string().optional(),
        relay: z.string().optional(),
        priority: z.enum(["normal", "urgent"]).optional(),
        reply: z.string().optional(),
        via: z.enum(["hook", "reply", "resume"]).optional(),
      },
    },
    async ({ action, id, mid, text, relay, priority, reply, via }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(action === "send" ? id : undefined);
        if (isToolResult(o)) return o;
        // TE-0352: tell and ack folded in — action picks the behaviour
        if (action === "send") {
          if (!id || !text) return errText("USAGE", 'mail action:"send" needs id and text');
          const m = await o.tell(id, s, text, { relay, priority });
          return okText(
            `sent ${m.id} on ${m.item} [${m.priority}] — ${m.session ? `for ${m.session}` : "queued for the next claimer"}`,
          );
        }
        if (action === "ack") {
          const message_id = mid ?? id;
          if (!message_id || !reply) {
            return errText("USAGE", 'mail action:"ack" needs mid and reply');
          }
          const m = await o.ack(message_id, s, reply);
          return okText(`acked ${m.id} on ${m.item}`);
        }
        const msgs = await o.mail(s, via ?? "reply");
        if (!msgs.length) return okText("no mail");
        return okText(
          msgs
            .map(
              (m) =>
                `${m.id} [${m.priority}] on ${m.item} — ${m.from}: ${m.text} — answer with: ack ${m.id} {reply}`,
            )
            .join("\n"),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "ack",
    {
      description:
        'Alias for mail {action:"ack"}: answer a delivered message — only the session it was ' +
        "delivered to may ack. id = M-NN; reply = your answer.",
      inputSchema: {
        id: z.string(),
        reply: z.string(),
      },
    },
    async ({ id, reply }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const m = await o.ack(id, s, reply);
        return okText(`acked ${m.id} on ${m.item}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "submit",
    {
      description:
        `${values.actions["submit"] ?? "submit"} work with evidence → ${REVIEW_STATUS}. summary = one plain line; ` +
        "commits are repo@sha (a bare sha resolves against the item's repos); " +
        "finding_states answers findings; extra_touches(+reason) ≤2 outside Touches; " +
        "lesson = retry harvest answer; lessons_used = ['#dom:n']|texts.",
      inputSchema: {
        id: z.string(),
        commits: z.array(z.string()).optional(),
        tests: z.string().optional(),
        summary: z.string().optional(),
        notes: z.string().optional(),
        what: z.string().optional(),
        how: z.string().optional(),
        walkthrough: z.string().optional(),
        cost: SubmitCost.optional(),
        provides: z.array(z.string()).optional(),
        extra_touches: z.array(z.string()).optional(),
        extra_touches_reason: z.string().optional(),
        unverified_reason: z.string().optional(),
        lessons_used: z.array(z.string()).optional(),
        finding_states: z
          .array(
            z.object({
              finding: z.number().int().min(1),
              state: FINDING_STATE,
              reason: z.string().optional(),
            }),
          )
          .optional(),
        lesson: lessonAnswerSchema.optional(),
      },
    },
    async ({ id, commits, tests, summary, notes, what, how, walkthrough, cost, provides, extra_touches, extra_touches_reason, unverified_reason, lessons_used, finding_states, lesson }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        // TE-0404: a retried task answers the harvest question first —
        // 'none' is legal; the answer becomes a pending lesson candidate.
        const g = await gateLesson(o, id, lesson, await o.hardItem(id), "submit");
        if (g.refusal) return g.refusal;
        const r = await o.submit(id, s, { commits, tests, summary, notes, what, how, walkthrough, cost, provides, extra_touches, extra_touches_reason, unverified_reason, lessons_used, finding_states });
        const verb = surfaceAction(o, id, "submit");
        const first = verb === "submit" ? `${REVIEW_STATUS} ${id}` : `${verb} ${id} → ${REVIEW_STATUS}`;
        const lines = [first + warnLines(r)];
        if (g.domain) lines.push(await recordLessonAnswer(o, s, id, g.domain, lesson!.text, g.scope));
        return okText(lines.join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    REVIEW_ACTION,
    {
      description:
        `${values.actions[REVIEW_ACTION] ?? REVIEW_ACTION} another session's submission — never your own. ` +
        "verdict ok|issues + STE summary; findings = {text, where?, must|should}. " +
        "issues|needs_human needs ask_human; issues may carry lesson; " +
        "answers = [{source,answer}] per review_question.",
      inputSchema: {
        id: z.string(),
        verdict: z.enum(["ok", "issues"]),
        summary: z.string(),
        note: z.string().optional(),
        needs_human: z.boolean().optional(),
        report: z.string().optional(),
        findings: z.array(reviewFinding).optional(),
        ask_human: askHuman.optional(),
        answers: z.array(z.object({ source: z.string(), answer: z.string() })).optional(),
        lesson: lessonAnswerSchema.optional(),
      },
    },
    async ({ id, verdict, summary, note, needs_human, report, findings, ask_human, answers, lesson }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        // TE-0404: an issues verdict answers the same harvest question —
        // 'none' is legal; the answer becomes a pending lesson candidate.
        const g = await gateLesson(o, id, lesson, verdict === "issues", REVIEW_ACTION);
        if (g.refusal) return g.refusal;
        const r = await o.review(id, s, verdict, note, summary, needs_human, report, findings, ask_human, answers);
        const where =
          r.meta.status === PROGRESS_STATUS
            ? " — sent back to the holder, claim kept"
            : r.meta.status === READY_STATUS
              ? ` — holder can't act here, claim released → ${READY_STATUS}`
              : r.meta.status === HOLD_STATUS
                ? ` — out of attempts, on ${HOLD_STATUS} for the human`
                : "";
        const verb = surfaceAction(o, id, REVIEW_ACTION);
        const lead = verb === REVIEW_ACTION ? `reviewed ${id}` : `${verb} ${id}`;
        const lines = [
          `${lead}: ${verdict}${needs_human ? " (needs the human's call — never auto-accepted)" : ""}${where}` +
            warnLines(r),
        ];
        if (g.domain) lines.push(await recordLessonAnswer(o, s, id, g.domain, lesson!.text, g.scope));
        return okText(lines.join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "bounce",
    {
      description:
        "Alias for review {verdict:\"issues\"} (one version): a bounce is review with verdict " +
        "\"issues\" — use review(id, \"issues\", summary, findings, ask_human). Same send-back " +
        `rules; the issues verdict answers '${LESSON_QUESTION}' via lesson {text, domain?} ` +
        "('none' is legal).",
      inputSchema: {
        id: z.string(),
        reason: z.string(),
        summary: z.string(),
        findings: z.array(reviewFinding).optional(),
        ask_human: askHuman,
        answers: z.array(z.object({ source: z.string(), answer: z.string() })).optional(),
        lesson: lessonAnswerSchema.optional(),
      },
    },
    async ({ id, reason, summary, findings, ask_human, answers, lesson }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        // TE-0404: a bounce is an issues verdict — it answers the harvest
        // question like review does ('none' is legal).
        const g = await gateLesson(o, id, lesson, true, "bounce");
        if (g.refusal) return g.refusal;
        const r = await o.bounce(id, s, reason, summary, findings, ask_human, answers);
        const m = r.meta;
        const where =
          m.status === PROGRESS_STATUS
            ? `${PROGRESS_STATUS} (holder fixes and resubmits)`
            : m.status === READY_STATUS
              ? `${READY_STATUS} — claim released${m.tier ? ` (tier ${m.tier})` : ""}`
              : `${m.status} — out of attempts, the human decides`;
        const lines = [`bounced ${id} → ${where} (attempt ${m.attempts ?? 0})`];
        if (g.domain) lines.push(await recordLessonAnswer(o, s, id, g.domain, lesson!.text, g.scope));
        return okText(lines.join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    HANDOFF_ACTION,
    {
      description:
        "Holder only, when stuck (same error twice, no progress): STOP, hand the item to a " +
        `fresh session. problem = exact error; tried = attempts + why; state, next = where work ` +
        `stands + next step. Claim released, branch kept → ${READY_STATUS}.`,
      inputSchema: {
        id: z.string(),
        problem: z.string(),
        tried: z.string(),
        state: z.string().optional(),
        next: z.string().optional(),
      },
    },
    async ({ id, problem, tried, state, next }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.handoff(id, s, { problem, tried, state, next });
        const m = r.meta;
        const verb = surfaceAction(o, id, HANDOFF_ACTION);
        const lead = verb === HANDOFF_ACTION ? `handed off ${id}` : `${verb} ${id}`;
        return okText(
          `${lead} → ${m.status} (attempt ${m.attempts ?? 0}${m.tier ? `, tier ${m.tier}` : ""}) — end this task now`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "rescope",
    {
      description:
        `Alias for edit (one version): change a ${DRAFT_STATUS.toUpperCase()}'s scope — only after the human returns it ` +
        `to ${DRAFT_STATUS}. touches replaces **Touches:** (list old and new); ` +
        "add_acceptance appends checks; reason required. Planner tiers only.",
      inputSchema: {
        id: z.string(),
        reason: z.string(),
        touches: z.array(z.string()).optional(),
        add_acceptance: z.array(z.string()).optional(),
      },
    },
    async ({ id, reason, touches, add_acceptance }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.rescope(id, s, { touches, addAcceptance: add_acceptance, reason });
        return okText(
          `rescoped ${id} → ${r.path} (still ${DRAFT_STATUS} — the human approves)` +
            (r.warnings?.length ? `\n${r.warnings.join("\n")}` : ""),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "flag_drop",
    {
      description:
        "Ask the human to drop a stale, superseded, duplicated or wrong task — human decides. " +
        `Stuck claim → ${HANDOFF_ACTION}.`,
      inputSchema: { id: z.string(), reason: z.string() },
    },
    async ({ id, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.flagDrop(id, s, reason);
        return okText(`flagged ${id} for drop — the human decides`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  // TE-0592: on the human profile the human-seat dispatch_block (the
  // dispatch lever in tools/human.ts) owns the name — the agent
  // self-eject verb is not served there
  if (binding.profile !== "human")
  server.registerTool(
    "dispatch_block",
    {
      description:
        "Self-eject a held item from auto-dispatch — not picked until 'te dispatch unblock'. " +
        "Holder only, reason required. Give-backs → release.",
      inputSchema: { id: z.string(), reason: z.string().min(1) },
    },
    async ({ id, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        await o.dispatchBlock(id, s, reason);
        return okText(
          `blocked ${id} from dispatch — only 'te dispatch unblock <id>' by the human lifts it`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "edit",
    {
      description:
        `Rewrite a ${DRAFT_STATUS.toUpperCase()} — planner tiers + reason. Fields: title, summary, acceptance, touches, ` +
        `${DEPENDS_FIELD}, ${PARENT_FIELD}/${FEATURE_FIELD}/tier/domains/sections, ${RELATES_FIELD}, ${FOUND_BY_FIELD}, targets, ` +
        `checks ([] clears). add_acceptance pairs with touches. Not a ${DRAFT_STATUS} → ask first.`,
      inputSchema: {
        id: z.string(),
        reason: z.string(),
        ...itemFields,
        /** draft epics only: the feature this plan delivers ("" clears) */
        feature: z.string().optional(),
        targets: z.array(z.string()).optional(),
        tier: enumOf([...values.tiers, "any"]).optional(),
        sections: z.record(z.string(), z.string()).optional(),
        checks: z.array(checkInput).nullable().optional(),
        /** rescope merge: appends checklist items instead of replacing — with touches only */
        add_acceptance: z.array(z.string()).optional(),
      },
    },
    async ({ id, reason, title, summary, acceptance, add_acceptance, touches, depends_on, parent, feature, relates, found_by, targets, tier, domains, sections, checks }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        // TE-0352: rescope folded in — add_acceptance appends instead of
        // replacing; it takes touches only, the rest is a plain edit call
        if (add_acceptance !== undefined) {
          const rest = { title, summary, acceptance, depends_on, parent, feature, relates, found_by, targets, tier, domains, sections, checks };
          if (Object.values(rest).some((v) => v !== undefined)) {
            return errText(
              "USAGE",
              "edit: add_acceptance goes with touches only — send the other fields as a second edit",
            );
          }
          const r = await o.rescope(id, s, { touches, addAcceptance: add_acceptance, reason });
          return okText(
            `rescoped ${id} → ${r.path} (still ${DRAFT_STATUS} — the human approves)` +
              (r.warnings?.length ? `\n${r.warnings.join("\n")}` : ""),
          );
        }
        const r = await o.editDraft(id, s, {
          reason,
          title,
          summary,
          acceptance,
          touches,
          depends_on,
          parent: parent === "" ? null : parent,
          feature: feature === "" ? null : feature,
          relates,
          found_by,
          targets,
          tier: tier === "any" ? null : tier,
          domains,
          sections,
          checks,
        });
        return okText(
          `edited ${id}${r.path ? ` → ${r.path}` : ""} (still ${DRAFT_STATUS} — the human approves)` +
            (r.warnings?.length ? `\n${r.warnings.join("\n")}` : ""),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "vet",
    {
      description:
        `Vet a light-tier ${DRAFT_STATUS} — higher tier required. verdict ok|issues ` +
        `+ note; autonomy:solo ok approves → ${READY_STATUS}.`,
      inputSchema: { id: z.string(), verdict: z.enum(["ok", "issues"]), note: z.string().optional() },
    },
    async ({ id, verdict, note }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(id);
        if (isToolResult(o)) return o;
        const r = await o.vet(id, s, verdict, note);
        return okText(`vetted ${id}: ${verdict}${r.approved ? ` → ${READY_STATUS} (autonomy: solo)` : ""}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "propose",
    {
      description:
        `Create ${DRAFT_STATUS} items for human approval. ≥1 domain each; fixes get #bug. ` +
        `${DEPENDS_FIELD}/${PARENT_FIELD}/${RELATES_FIELD} may use #N. ` +
        `tier = least capable model; targets locks; ${FEATURE_FIELD} belongs to ${CONTAINER_TYPE}s.`,
      inputSchema: {
        items: z.array(
          z.object({
            ...itemFields,
            type: enumOf(values.types).optional(),
            title: z.string(),
            project: z.string().optional(),
            targets: z.array(z.string()).optional(),
            /** epics only: the feature this plan delivers — a feature id (never claimed, status derived) */
            feature: z.string().optional(),
            checks: z.array(checkInput).optional(),
            simple: z.string().optional(),
            /** folder id the new node is filed in, in the create write itself (TE-0527) */
            folder: z.string().optional(),
            /** fill for the node's ## sections — the type's pack-declared ones (TE-0422) */
            sections: z.record(z.string(), z.string()).optional(),
            /** minimum model tier to claim it — the pack's tier values */
            tier: enumOf(values.tiers).optional(),
            /** TE-0768: the Apps an idea or discussion is about — App names or keys */
            apps: z.array(z.string()).optional(),
          }),
        ),
      },
    },
    async ({ items }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        // TE-0793: propose is focus-defaulted — a pinned focus names the
        // workspace, so the item lands in the focus workspace's default project
        const o = opsFor(binding, ctx, undefined, undefined, true);
        if (isToolResult(o)) return o;
        const { ids, files, ready, impact, warnings } = await o.propose(items, s);
        return okText(
          (files.length
            ? ids.map((id, i) => `proposed ${id} → ${files[i]}`).join("\n")
            : `proposed ${ids.join(", ")}`) +
            (ready.length ? `\n${READY_STATUS} (autonomy: solo): ${ready.join(", ")}` : "") +
            (impact?.length ? `\n${impact.join("\n")}` : "") +
            (warnings?.length ? `\n${warnings.join("\n")}` : ""),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  // TE-0527: folder writes — planner and human-facing profiles only
  // (src/mcp/server/mcp.ts owns that table). Folders organize nodes only.
  server.registerTool(
    "mkdir",
    {
      description: "Create a folder in a folder set. parent = parent folder id.",
      inputSchema: {
        set: z.string(),
        name: z.string(),
        parent: z.string().optional(),
        fields: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async ({ set, name, parent, fields }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.createFolder({ set, name, parent, fields }, s);
        return okText(`folder ${r.id} "${r.name}"`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "rename",
    {
      description: "Rename a folder. The folder id stays the same.",
      inputSchema: { id: z.string(), name: z.string() },
    },
    async ({ id, name }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.renameFolder(id, name, s);
        return okText(`folder ${r.id} "${r.name}"`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "mv",
    {
      description: "Move items or folders into one folder; to='root' moves them to the set root.",
      inputSchema: { ids: z.array(z.string()).min(1), to: z.string() },
    },
    async ({ ids, to }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.folderMove(ids, to, s);
        return okText(r.moved.map((m) => `moved ${m.id} → ${m.to}`).join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "rm",
    {
      description: "Remove a folder. Its items and child folders move to its parent; no item is deleted.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.deleteFolder(id, s);
        return okText(`removed folder ${r.id}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "lesson",
    {
      description:
        "Share a hard-won lesson — {domain, text, source?, apps?, machines?}: a candidate waits in the inbox; " +
        "accepted shows in brief.",
      inputSchema: {
        domain: z.string(),
        text: z.string(),
        source: z.string().optional(),
        apps: z.string().optional(),
        machines: z.string().optional(),
      },
    },
    async ({ domain, text, source, apps, machines }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.lesson(s, domain, appendLessonScope(text, lessonScopeOf(o, { apps, machines })), source);
        // TE-0786: the reply names the Apps the lesson bound by default
        const bound = r.apps?.length ? ` (apps: ${r.apps.join(", ")})` : "";
        return okText(
          r.merged
            ? `lesson for #${r.domain} already there — refreshed line ${r.merged}${bound}`
            : `lesson #${r.pending} for #${r.domain} waits in the inbox for the human${bound}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "repo_context",
    {
      description:
        "Fix one section of a repo's context card (repos/<repo>.context.md, ≤80 lines, shown " +
        "in brief) — one section per call.",
      inputSchema: { repo: z.string(), section: z.string(), text: z.string() },
    },
    async ({ repo, section, text }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.repoContext(s, repo, section, text);
        return okText(`repo context updated: ${r.repo} — ${r.section}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "capture",
    {
      description:
        `Save a chat as a ${DISCUSSION_TYPE} — DISC-NN-<slug>.md + .transcript.md under ## Artifacts. ` +
        "sections = bodies keyed by heading; transcript_text|_path = raw chat. " +
        "Secret hits refuse unless redact.",
      inputSchema: {
        title: z.string(),
        project: z.string().optional(),
        summary: z.string().optional(),
        /** bodies of the fixed sections, keyed by heading (e.g. "Key points") */
        sections: z.record(z.string(), z.string()).optional(),
        participants: z.array(z.string()).optional(),
        relates: z.array(z.string()).optional(),
        transcript_text: z.string().optional(),
        transcript_path: z.string().optional(),
        domains: z.array(z.string()).optional(),
        /** folder id the new discussion is filed in, in the create write itself (TE-0527) */
        folder: z.string().optional(),
        /** TE-0768: the Apps the saved chat is about — App names or keys */
        apps: z.array(z.string()).optional(),
        redact: z.boolean().optional(),
        sensitive: z.boolean().optional(),
        keep_raw: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.capture(s, args);
        return okText(
          `captured ${r.id} → ${r.file}\ntranscript → ${r.transcript}` +
            // TE-0786: the reply names the Apps the discussion bound by default
            ((r as { apps?: string[] }).apps?.length
              ? `\napps: ${(r as { apps: string[] }).apps.join(", ")}`
              : "") +
            (r.raw_store ? `\nraw export → ${r.raw_store} (this machine only)` : "") +
            (r.redacted ? `\nredacted ${r.redacted} secret-looking string(s)` : "") +
            (r.secret_hits?.length ? `\nsecret hits kept (!sensitive): ${r.secret_hits.join(", ")}` : "") +
            `\nwarning: ${r.warning}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "promote",
    {
      description:
        `Promote a ${DISCUSSION_TYPE} line — {id, section, line, to lesson|decision, domain?}: a ` +
        "pending candidate the human settles.",
      inputSchema: {
        id: z.string(),
        section: z.enum(["guidelines", "decisions"]),
        line: z.string(),
        to: z.enum(["lesson", "decision"]),
        domain: z.string().optional(),
        /** TE-0768: the Apps the decision is about — absent inherits the discussion's */
        apps: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops(args.id);
        if (isToolResult(o)) return o;
        const r = await o.promote(s, args);
        return okText(
          `promoted ${r.id} line → ${r.pending}\n` +
            `promotion #${r.promotion.n} pending — the human approves or rejects in the inbox`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  // TEO-0020 / DISC-26: a chat session saves the scan it made as a batch.
  // The record stays inert until the human seat confirms it; growth and the
  // night run read the same record.
  server.registerTool(
    "batch_propose",
    {
      description:
        "Save a batch (B-NNNN) — seeds [{id, reason}], end rules (on_empty required; until, " +
        "max_failures, max_questions optional) and growth limits. Inert until the human seat confirms.",
      inputSchema: {
        seeds: z
          .array(z.object({ id: z.string().min(1), reason: z.string().min(1) }))
          .min(1),
        end_rules: z.object({
          until: z.string().optional(),
          on_empty: z.boolean(),
          max_failures: z.number().int().positive().optional(),
          max_questions: z.number().int().positive().optional(),
        }),
        limits: z
          .object({
            max_grown: z.number().int().min(0).optional(),
            max_depth: z.number().int().min(0).optional(),
          })
          .optional(),
        powers: z.array(z.string()).optional(),
        ws: z.string().optional(),
      },
    },
    async ({ seeds, end_rules, limits, powers, ws }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = opsFor(binding, ctx, ws);
        if (isToolResult(o)) return o;
        const batch = o.batchPropose(
          {
            seeds,
            end_rules,
            ...(limits ? { limits } : {}),
            ...(powers ? { powers } : {}),
          },
          { session: s.id, machine: s.machine },
        );
        return okText(
          `${batch.id} saved — ${batch.members.length} member(s); the human seat confirms it with batch_confirm`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  // TE-0593 / DC4: an agent proposes a mandate — scope, powers, budget and
  // stop rules in one record. It is only a proposal: nothing runs under it
  // until the human confirms (te mandate confirm, the inbox card, or the
  // human MCP). drop/delete/rollback/push are never grantable.
  server.registerTool(
    "mandate_propose",
    {
      description:
        "Propose a mandate (M-NNNN) — the human's request turned into scope (a dispatch " +
        "selector), powers (approve, answer, accept, reject, hold, block, unblock), budget " +
        "(max_runs/max_hours/max_cost) and stop rules. Inert until the human confirms it; " +
        "every refusal names the mandate. drop/delete/rollback/push can never be powers.",
      inputSchema: {
        request: z.string().min(1),
        scope: z.string().min(1),
        powers: z.array(z.string()).min(1),
        budget: z
          .object({
            max_runs: z.number().int().positive().optional(),
            max_hours: z.number().positive().optional(),
            max_cost: z.number().positive().optional(),
          })
          .optional(),
        stop: z.object({ no_progress: z.number().int().positive().optional() }).optional(),
        escalate: z.array(z.string()).optional(),
        ws: z.string().optional(),
      },
    },
    async ({ request, scope, powers, budget, stop, escalate, ws }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = opsFor(binding, ctx, ws);
        if (isToolResult(o)) return o;
        const m = o.mandatePropose(
          {
            request,
            scope,
            powers,
            ...(budget ? { budget } : {}),
            ...(stop ? { stop } : {}),
            ...(escalate ? { escalate } : {}),
          },
          { session: s.id, machine: s.machine },
        );
        return okText(
          `${m.id} proposed — inert until the human confirms it ` +
            `(te mandate confirm ${m.id}); scope '${m.scope}', powers ${m.powers.join(",")}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );
}
