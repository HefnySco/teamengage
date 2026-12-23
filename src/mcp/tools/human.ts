import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DaemonCtx, WorkspaceRuntime } from "../../daemon/server/context.js";
import type { Dispatcher } from "../../daemon/dispatch/dispatch.js";
import { WorkspaceOps, type MandateAmendOutcome } from "../../daemon/api/ops.js";
import { inboxSections } from "../../daemon/api/api.js";
import { handoffStatus, handoffLines } from "../../daemon/sync/sync.js";
import { pickWorkspace, type AgentBinding } from "../server/mcp.js";
import { errText, errFrom, okText, type ToolResult } from "../format.js";
import { fixedMandateSlotOf } from "../../core/mandate/mandate.js";
import { NotFoundError } from "../../core/model/errors.js";

/**
 * TE-0592: the human-seat tools — registered only on the `human` MCP
 * profile (`te mcp --human`, server name `teamengage-human`). A chat agent
 * with no shell reaches the human's levers through them: the dispatch
 * report and controls, the inbox status and the answer. They run as the
 * human — never with an agent session: the profile mints none (hello and
 * start refuse in server/mcp.ts) and every handler refuses once the
 * binding holds a session or saw an `x-te-session` header.
 */

const UNAUTHORIZED_TEXT =
  "human-seat tools take the human token only — an agent session token was presented";

/** The seat check every human tool runs first — UNAUTHORIZED on an agent session. */
function seatCheck(binding: AgentBinding): ToolResult | undefined {
  if (binding.session || binding.agentSession) return errText("UNAUTHORIZED", UNAUTHORIZED_TEXT);
  return undefined;
}

/** The workspace's dispatcher — the same lookup GET/POST /api/dispatch uses. */
function dispatcherFor(ctx: DaemonCtx, wsr: WorkspaceRuntime): Dispatcher | ToolResult {
  let name: string | undefined;
  for (const [key, w] of ctx.workspaces) {
    if (w === wsr) {
      name = key;
      break;
    }
  }
  name ??= wsr.ws.name;
  const d = ctx.dispatchers?.get(name);
  if (!d) return errText("NOT_FOUND", `no dispatch for workspace '${name}'`);
  return d;
}

const isErr = (x: unknown): x is ToolResult =>
  typeof x === "object" && x !== null && Array.isArray((x as ToolResult).content);

export function registerHumanTools(server: McpServer, binding: AgentBinding, ctx: DaemonCtx): void {
  server.registerTool(
    "dispatch_report",
    {
      description:
        "The dispatch report — what each agent does now, the next picks, what waits on the human, failures and blocks. The same data as GET /api/dispatch/report.",
      inputSchema: { ws: z.string().optional() },
    },
    ({ ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const w = pickWorkspace(binding, ctx, ws);
        if (isErr(w)) return w;
        const d = dispatcherFor(ctx, w);
        if (isErr(d)) return d;
        return okText(JSON.stringify(d.report(), null, 2));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "dispatch_stop",
    {
      description:
        "Stop one running dispatch child — its uncommitted work is kept as a WIP commit. Ask the human before calling unless the human named the item. release frees the item's claim; block also blocks it from dispatch (needs a reason).",
      inputSchema: {
        id: z.string(),
        release: z.boolean().optional(),
        block: z.string().optional(),
      },
    },
    async ({ id, release, block }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const itemId = id.trim().toUpperCase();
        const blockReason = block?.trim();
        if (block !== undefined && !blockReason) {
          return errText("USAGE", "dispatch_stop block needs a non-empty reason");
        }
        const w = pickWorkspace(binding, ctx, undefined, itemId);
        if (isErr(w)) return w;
        const d = dispatcherFor(ctx, w);
        if (isErr(d)) return d;
        await d.stopItem(itemId, release ?? false, blockReason || undefined);
        if (d.isEnabled()) d.tick();
        return okText(
          `${itemId} stopped${release ? " — claim released" : ""}${blockReason ? ` — blocked: ${blockReason}` : ""}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "dispatch_pause",
    {
      description:
        "Pause dispatch — no new agent starts. kill also stops the running children. Ask the human before calling unless the human asked for the pause.",
      inputSchema: {
        reason: z.string().optional(),
        kill: z.boolean().optional(),
      },
    },
    ({ reason, kill }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const w = pickWorkspace(binding, ctx);
        if (isErr(w)) return w;
        const d = dispatcherFor(ctx, w);
        if (isErr(d)) return d;
        const text = reason?.trim();
        d.pause(text || undefined, kill ?? false);
        if (d.isEnabled()) d.tick();
        return okText(
          `dispatch paused${text ? `: ${text}` : ""}${kill ? " — running children killed" : ""}`,
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "dispatch_resume",
    {
      description: "Resume dispatch after a pause — lifts the pause and lets the next tick start agents again.",
      inputSchema: {},
    },
    () => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const w = pickWorkspace(binding, ctx);
        if (isErr(w)) return w;
        const d = dispatcherFor(ctx, w);
        if (isErr(d)) return d;
        const wasPaused = d.status().paused !== null;
        d.unpause();
        if (d.isEnabled()) d.tick();
        return okText(wasPaused ? "dispatch resumed" : "dispatch was not paused");
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "dispatch_block",
    {
      description:
        "Keep one item out of auto-dispatch until dispatch_unblock — the human's block, recorded with its reason.",
      inputSchema: { id: z.string(), reason: z.string() },
    },
    async ({ id, reason }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const itemId = id.trim().toUpperCase();
        const text = reason.trim();
        if (!text) return errText("USAGE", "dispatch_block needs a non-empty reason");
        const w = pickWorkspace(binding, ctx, undefined, itemId);
        if (isErr(w)) return w;
        const d = dispatcherFor(ctx, w);
        if (isErr(d)) return d;
        await d.blockItem(itemId, text);
        if (d.isEnabled()) d.tick();
        return okText(`${itemId} blocked from dispatch: ${text}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "dispatch_unblock",
    {
      description: "Clear a dispatch_block — the item can be picked again.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const itemId = id.trim().toUpperCase();
        const w = pickWorkspace(binding, ctx, undefined, itemId);
        if (isErr(w)) return w;
        const d = dispatcherFor(ctx, w);
        if (isErr(d)) return d;
        await d.unblockItem(itemId);
        if (d.isEnabled()) d.tick();
        return okText(`${itemId} unblocked`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "status",
    {
      description:
        "What needs the human now — drafts, questions, reviews, attention flags, waits and findings, like 'te status'.",
      inputSchema: { ws: z.string().optional() },
    },
    async ({ ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const w = pickWorkspace(binding, ctx, ws);
        if (isErr(w)) return w;
        const ops = new WorkspaceOps(w, ctx.sessions, w.links, ctx.home);
        const s = inboxSections(ops);
        const findings = [...(ctx.machineFindings ?? []), ...(await ops.findings())];
        const lines = [
          `workspace ${w.ws.name}`,
          `drafts: ${s.drafts.map((i) => i.meta.id).join(", ") || "-"}`,
          `questions: ${s.questions.map((i) => `${i.meta.id} — ${i.meta.question?.text ?? ""}`).join("; ") || "-"}`,
          `reviews: ${s.reviews.map((i) => i.meta.id).join(", ") || "-"}`,
          `attention: ${s.attention.length}`,
          `accept waits: ${s.acceptWaiting.map((x) => `${x.id} (needs ${x.deps.join(", ")})`).join(", ") || "-"}`,
          `drop flags: ${s.dropFlags.map((i) => `${i.meta.id} (${i.meta.drop_request?.by ?? "?"})`).join(", ") || "-"}`,
          `conflicted claims: ${s.claims.map((c) => c.item).join(", ") || "-"}`,
          `dispatch blocks: ${s.dispatchBlocks.map((i) => `${i.meta.id} — ${i.meta.dispatch_blocked?.reason ?? ""}`).join("; ") || "-"}`,
          `findings: ${findings.length}`,
        ];
        lines.push(...handoffLines(await handoffStatus(w)));
        return okText(lines.join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "answer",
    {
      description:
        "Answer an item's open question — the human's reply, recorded as a decision on the item.",
      inputSchema: {
        id: z.string(),
        text: z.string().min(1),
        ws: z.string().optional(),
      },
    },
    async ({ id, text, ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const itemId = id.trim().toUpperCase();
        const w = pickWorkspace(binding, ctx, ws, itemId);
        if (isErr(w)) return w;
        const ops = new WorkspaceOps(w, ctx.sessions, w.links, ctx.home);
        const r = await ops.answer(itemId, text.trim());
        // TE-0786: the reply names the Apps the answer's decision bound by default
        const bound = r.apps?.length ? ` (apps: ${r.apps.join(", ")})` : "";
        return okText(`${itemId} answered → ${r.meta.status}${bound}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  // ---- batches (TEO-0020 / DISC-26): the human seat confirms a proposal --

  server.registerTool(
    "batch_confirm",
    {
      description:
        "Confirm a proposed batch — it opens for the night run. words is required: the human's instruction, recorded verbatim on the batch.",
      inputSchema: {
        id: z.string(),
        words: z.string().min(1),
        ws: z.string().optional(),
      },
    },
    ({ id, words, ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      if (!words.trim()) return errText("USAGE", "batch_confirm needs the human's words");
      try {
        const w = pickWorkspace(binding, ctx, ws);
        if (isErr(w)) return w;
        const ops = new WorkspaceOps(w, ctx.sessions, w.links, ctx.home);
        const batch = ops.batchConfirm(
          id.trim().toUpperCase(),
          { session: "human", machine: ops.store.machine },
          words.trim(),
        );
        return okText(`${batch.id} → ${batch.state} — human words recorded`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  // ---- mandates (TE-0593 / DC4): the human's lifecycle levers ------------

  const mandateOps = (ws?: string): WorkspaceOps | ToolResult => {
    const w = pickWorkspace(binding, ctx, ws);
    if (isErr(w)) return w;
    return new WorkspaceOps(w, ctx.sessions, w.links, ctx.home);
  };
  const mandateId = (raw: string) => raw.trim().toUpperCase();

  /** Slot names resolve through the stored fixed record; an M-id only case-converts. */
  const mandateAmendTargetId = (ops: WorkspaceOps, raw: string): string => {
    const target = raw.trim();
    const slot = fixedMandateSlotOf(target);
    if (!slot) return mandateId(target);
    const found = ops.mandates.list().find((m) => m.fixed === slot);
    if (!found) throw new NotFoundError(`no fixed steward slot '${slot}'`);
    return found.id;
  };

  const mandateAmendText = (outcome: MandateAmendOutcome): string => {
    const lines = [
      `${outcome.mandate.id} ${outcome.dry_run ? "dry run — nothing written" : "amended"}`,
    ];
    for (const move of outcome.moves) lines.push(`  ${move.message}`);
    for (const refusal of outcome.refusals) lines.push(`  refused: ${refusal.message}`);
    if (!outcome.moves.length && !outcome.refusals.length) lines.push("  no item moves");
    if (!outcome.dry_run && outcome.changed.length) {
      lines.push(`  written: ${[...new Set(outcome.changed.map((m) => m.id))].join(", ")}`);
    }
    return lines.join("\n");
  };

  server.registerTool(
    "mandate_list",
    {
      description: "Every mandate record (M-NNNN) — state, scope, powers, budget and use count.",
      inputSchema: { ws: z.string().optional() },
    },
    ({ ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const o = mandateOps(ws);
        if (isErr(o)) return o;
        const list = o.mandates.list();
        if (!list.length) return okText("no mandates");
        return okText(
          list
            .map(
              (m) =>
                `${m.id} [${m.state}] ${m.request} — scope '${m.scope}', powers ${m.powers.join(",")}, ` +
                `used ${m.runs} run(s)` +
                `${m.ended_reason ? `, ended: ${m.ended_reason}` : ""}` +
                `${m.notice ? `, notice: ${m.notice}` : ""}`,
            )
            .join("\n"),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "mandate_show",
    {
      description: "One mandate record in full — the JSON the file holds.",
      inputSchema: { id: z.string(), ws: z.string().optional() },
    },
    ({ id, ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        const o = mandateOps(ws);
        if (isErr(o)) return o;
        return okText(JSON.stringify(o.mandates.require(mandateId(id)), null, 2));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "mandate_amend",
    {
      description:
        "Amend a fixed steward — id may be M-NNNN or light/full/custom in any case. scope changes the exclusive filter (empty = off); powers change only the custom slot. Prints item moves or the refusal.",
      inputSchema: {
        id: z.string(),
        scope: z.string().optional(),
        powers: z.union([z.array(z.string()), z.string()]).optional(),
        dry_run: z.boolean().optional(),
        ws: z.string().optional(),
      },
    },
    ({ id, scope, powers, dry_run, ws }) => {
      const no = seatCheck(binding);
      if (no) return no;
      try {
        if (scope === undefined && powers === undefined) {
          return errText("USAGE", "mandate_amend needs scope or powers");
        }
        const o = mandateOps(ws);
        if (isErr(o)) return o;
        const target = mandateAmendTargetId(o, id);
        const powerList = Array.isArray(powers) ? powers : powers?.split(",");
        const outcome = o.mandateAmend(
          target,
          {
            ...(scope !== undefined ? { scope } : {}),
            ...(powerList !== undefined ? { powers: powerList } : {}),
          },
          { session: "human", machine: o.store.machine },
          { dryRun: dry_run === true },
        );
        return okText(mandateAmendText(outcome));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  const mandateLever = (
    name: "mandate_confirm" | "mandate_pause" | "mandate_resume" | "mandate_end" | "mandate_ack",
    description: string,
    run: (o: WorkspaceOps, id: string, reason?: string) => unknown,
  ) =>
    server.registerTool(
      name,
      {
        description,
        inputSchema: {
          id: z.string(),
          reason: z.string().optional(),
          ws: z.string().optional(),
        },
      },
      ({ id, reason, ws }) => {
        const no = seatCheck(binding);
        if (no) return no;
        try {
          const o = mandateOps(ws);
          if (isErr(o)) return o;
          const m = run(o, mandateId(id), reason?.trim() || undefined) as {
            id: string;
            state: string;
          };
          return okText(`${m.id} → ${m.state}`);
        } catch (e) {
          return errFrom(e);
        }
      },
    );

  mandateLever(
    "mandate_confirm",
    "Confirm a proposed mandate — it becomes active and its budget clock starts. The human's call only.",
    (o, id) => o.mandateConfirm(id),
  );
  mandateLever(
    "mandate_pause",
    "Pause an active mandate — mandated actions refuse while paused.",
    (o, id) => o.mandatePause(id),
  );
  mandateLever(
    "mandate_resume",
    "Resume a paused mandate.",
    (o, id) => o.mandateResume(id),
  );
  mandateLever(
    "mandate_end",
    "End a mandate for good — every further mandated action is refused naming it.",
    (o, id, reason) => o.mandateEnd(id, reason),
  );
  mandateLever(
    "mandate_ack",
    "Acknowledge a mandate's inbox notice (a budget stop's one line) — clears it from the inbox.",
    (o, id) => o.mandateAck(id),
  );
}
