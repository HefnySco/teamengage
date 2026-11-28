import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import type { AgentBinding } from "../server/mcp.js";
import type { WorkspaceOps } from "../../daemon/api/ops.js";
import { okText, errFrom, type ToolResult } from "../format.js";
import { opsFor, needSession, isToolResult } from "./read.js";
import { SubmitCost } from "../../core/model/item.js";

/**
 * Write tools (DESIGN §7): claim, release, withdraw, log, ask, submit, review, bounce,
 * propose. All mutations go through the store — serialized, CAS-checked,
 * committed.
 */

/** A finding the reviewer sends (GL-0321) — state/reason are the holder's. */
/** GL-0344: the human's short decision card — problem ≤40 w, recommendation ≤30 w, 2–3 options ≤4 w each. */
/** TE-0177: an over-limit human-facing field warns in the reply — the action stands. */
const warnLines = (r: { warnings?: string[] }) =>
  r.warnings?.length ? "\n" + r.warnings.map((w) => `warn: ${w}`).join("\n") : "";

const askHuman = z.object({
  problem: z.string(),
  recommendation: z.string(),
  options: z.array(z.string()).optional(),
});

const reviewFinding = z.object({
  text: z.string().min(1),
  where: z.string().optional(),
  severity: z.enum(["must", "should"]),
});

/** A machine check of a `## Checks` section (GL-0348). */
const checkInput = z.object({
  name: z.string().min(1),
  repo: z.string().optional(),
  run: z.string().optional(),
  timeout: z.number().int().positive().optional(),
  expect_exit: z.number().int().optional(),
});

export function registerWriteTools(
  server: McpServer,
  binding: AgentBinding,
  ctx: DaemonCtx,
): void {
  const ops = (): WorkspaceOps | ToolResult => opsFor(binding, ctx);
  const session = () => needSession(binding);

  server.registerTool(
    "claim",
    {
      description:
        "Take an item: writes the claim file, locks targets, sets up worktrees/snapshots. " +
        "On an in_review item with an AI 'issues' verdict this takes the claim over — same machine only. " +
        "Same for an in_progress item whose holder session ended — claim, worktree and branch become yours.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const { claim, version, overlap } = await o.claim(id, s);
        const warn = overlap.length
          ? `\nwarn: ${overlap.map((o) => `${o.id} touches ${o.paths.join(", ")}`).join("; ")}`
          : "";
        return okText(`claimed ${id} v${version} holder=${claim.holder}${warn}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "release",
    {
      description: "Give back an item (claim deleted, work kept).",
      inputSchema: { id: z.string(), note: z.string().optional() },
    },
    async ({ id, note }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        await o.release(id, s, note);
        return okText(`released ${id} → ready`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "withdraw",
    {
      description:
        "Holder only: pull your own submission back to keep working — in_review → in_progress, " +
        "claim and worktree kept. Use it to fix something you spotted before the human looks.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        await o.withdraw(id, s);
        return okText(`withdrew ${id} → in_progress`);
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
        const o = ops();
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
        "Add a note (multi-line markdown, in STE) to an item: appended to the task file's ## Notes with a timestamp. " +
        "Use it for findings worth keeping in the task; progress goes in log. No claim needed.",
      inputSchema: { id: z.string(), text: z.string() },
    },
    async ({ id, text }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.note(id, s, text);
        return okText(`noted ${id} → ${r.path}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "simple",
    {
      description:
        "Write the item's plain-English version for the human in STE (ASD-STE100 Simplified Technical English — " +
        "a short, non-technical explanation of what and why). " +
        "Writes a ## Simple section into the task file (an existing .simple.md companion is updated instead). No claim needed.",
      inputSchema: { id: z.string(), text: z.string() },
    },
    async ({ id, text }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.simple(id, s, text);
        return okText(`simple ${id} → ${r.path}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "supersede",
    {
      description:
        "Correct a wrong ## Evidence line — append-only: adds a 'supersedes' entry that names the old " +
        "line (line), the correct value (correct) and why (reason). The old line stays visible; " +
        "evidence is never rewritten. No claim needed.",
      inputSchema: {
        id: z.string(),
        line: z.string(),
        correct: z.string(),
        reason: z.string().optional(),
      },
    },
    async ({ id, line, correct, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        await o.supersede(id, s, { line, correct, reason });
        return okText(`superseded evidence on ${id}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "attach",
    {
      description:
        "Attach a file to an item's ## Artifacts: copies it to <root>/.artifacts/<project>/<id-lowercase>-<basename> " +
        "(no copy when the file already sits under .artifacts/), adds '- <path> — <caption> [#domain …] [!sensitive]' " +
        "and a log entry. Any session may attach to any item — no claim needed (like ask); planners attach mockups to drafts. " +
        "Omit domains to inherit the item's tags — domains is for artifact-specific tags only; a copy of the item's " +
        "domains is written with no own tags anyway (it would freeze a stale snapshot). " +
        "Refused: a '..' path or a file outside the task folder, a name clash with different content, a file over " +
        "workspace.yaml artifacts.max_mb (default 5), a type outside png jpg webp gif svg pdf html md txt json csv. " +
        "sensitive: true tags the line !sensitive — the file still goes into the plans git repo, and the reply warns.",
      inputSchema: {
        id: z.string(),
        path: z.string(),
        caption: z.string(),
        domains: z.array(z.string()).optional(),
        sensitive: z.boolean().optional(),
      },
    },
    async ({ id, path, caption, domains, sensitive }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.attach(id, s, { path, caption, domains, sensitive });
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
        "Remove one line from an item's ## Artifacts — the file on disk stays. Any session, no claim needed.",
      inputSchema: { id: z.string(), path: z.string() },
    },
    async ({ id, path }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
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
        "Record a question → item waits for the human. " +
        "to: \"peer\" asks another agent first — the item stays in_progress, " +
        "an eligible session answers with answer_peer, and only a question " +
        "left unanswered past peer_answer_after reaches the human. " +
        "question is at most 40 words — context carries the detail, no limit, stored apart.",
      inputSchema: {
        id: z.string(),
        question: z.string(),
        options: z.array(z.string()).optional(),
        to: z.literal("peer").optional(),
        context: z.string().optional(),
      },
    },
    async ({ id, question, options, to, context }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.ask(id, s, question, options, to, context);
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
        "Answer another session's peer question (ask to: peer). " +
        "You must not be the asker, and your tier must be the asker's or higher. " +
        "The answer lands in the item's ## Notes and the holder sees it in brief.",
      inputSchema: {
        id: z.string(),
        answer: z.string(),
      },
    },
    async ({ id, answer }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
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
        "TE-0285 (T1): queue a message for an item's holder — a RELAY only: " +
        "an agent may not tell another agent; pass the human's request in " +
        "relay (required — without it the call is refused) and the record " +
        "reads 'relayed by <you> for the human'. The human's own channel is " +
        "`te tell` / the item page's Tell box. An item with no holder keeps " +
        "the message queued for its next claimer.",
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
        const o = ops();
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
        "TE-0285 (T1): pick up messages queued for the items you hold — each " +
        "is marked delivered with `via` (reply: you polled; hook/resume: the " +
        "framework handed it to you). Answer every one with ack.",
      inputSchema: {
        via: z.enum(["hook", "reply", "resume"]).optional(),
      },
    },
    async ({ via }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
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
        "TE-0285 (T1): answer a message that was delivered to you — only the " +
        "session it was delivered to may ack. id is the message id (M-NN), " +
        "reply your answer for the human.",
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
        "Hand work to the human with evidence. " +
        "summary is required — one short line for the human under ## For the human (plain words, no code names; " +
        "what+how+notes are accepted for one release and fold into it). " +
        "tests auto-fills from te verify results when omitted; walkthrough (the agent layer's longer STE " +
        "explanation, shown as ## Walkthrough) is required on heavy-tier tasks only. " +
        "cost is optional — report {model, tokens_in, tokens_out, usd} when your runner gives them; " +
        "it lands as a cost: line in ## Evidence and feeds te metrics. " +
        "When the last review left findings, answer them in finding_states — " +
        "{finding: <1-based number>, state: done|skipped, reason?} for each; " +
        "a `must` finding left unanswered refuses the submit. " +
        "provides is optional — short lines naming what the task now provides " +
        "(an API, a file, a message id, a command); dependents see them in their brief. " +
        "extra_touches declares up to 2 repo:path files the commit carries outside the task's " +
        "Touches, with extra_touches_reason — they land as 'outside scope' lines the reviewer " +
        "judges; a path locked by another live claim is refused. " +
        "If the item has ## Checks, submit needs a passed te verify result per check at the repo HEAD — " +
        "unverified_reason submits without it; the reason lands in ## Evidence and the ok review " +
        "becomes needs_human (never auto-accepted).",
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
        finding_states: z
          .array(
            z.object({
              finding: z.number().int().min(1),
              state: z.enum(["done", "skipped"]),
              reason: z.string().optional(),
            }),
          )
          .optional(),
      },
    },
    async ({ id, commits, tests, summary, notes, what, how, walkthrough, cost, provides, extra_touches, extra_touches_reason, unverified_reason, finding_states }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.submit(id, s, { commits, tests, summary, notes, what, how, walkthrough, cost, provides, extra_touches, extra_touches_reason, unverified_reason, finding_states });
        const lines = [`in_review ${id}` + warnLines(r)];
        // TE-0198: a task that needed retries taught something — ask the
        // agent to leave it behind. Advisory only, the submit stands.
        const attempts = o.index.get(id)?.meta.attempts ?? 0;
        if (attempts > 0) {
          lines.push(
            `this task needed ${attempts} attempt(s) — leave a lesson for the next agent: lesson {domain, text} or repo_context {repo, section, text}`,
          );
        }
        return okText(lines.join("\n"));
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "review",
    {
      description:
        "Peer-review a submission as a different session than the holder (find them: query status=in_review). " +
        "Read the task file, the Walkthrough and Evidence sections and the actual diff/tests first, then record " +
        "verdict ok|issues with summary (required — STE prose for the human: what you verified and why the " +
        "verdict) and findings: the optional numbered list for whoever fixes it ({text, where, severity " +
        "must|should} — a `must` blocks the next submit until the holder marks it done or skipped). " +
        "note and report are accepted for one release and render inside the findings list — put fix detail " +
        "in findings instead. " +
        "A review with needs_human or verdict issues needs ask_human — the human's short card: " +
        "{problem ≤40 words, recommendation ≤30 words, options? two or three labels ≤4 words each, " +
        "accepted for one release and folded into the findings list}. " +
        "Set needs_human for an 'ok, but…' verdict — looks right, yet a judgement call only the human should make " +
        "(risky area, a step you could not verify, unclear acceptance); it is never auto-accepted. " +
        "An issues verdict is the one send-back path: a holder live on this machine keeps the claim and fixes; " +
        "a dead or outgrown holder's claim goes to ready (branch kept) so the fix isn't stranded; a holder on " +
        "another machine keeps its claim — the item stays in_review for that machine to pick up. " +
        "After 2 issues verdicts in a row the item stays in review for the human. " +
        "Never review your own submission.",
      inputSchema: {
        id: z.string(),
        verdict: z.enum(["ok", "issues"]),
        summary: z.string(),
        note: z.string().optional(),
        needs_human: z.boolean().optional(),
        report: z.string().optional(),
        findings: z.array(reviewFinding).optional(),
        ask_human: askHuman.optional(),
      },
    },
    async ({ id, verdict, summary, note, needs_human, report, findings, ask_human }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.review(id, s, verdict, note, summary, needs_human, report, findings, ask_human);
        const where =
          r.meta.status === "in_progress"
            ? " — sent back to the holder, claim kept"
            : r.meta.status === "ready"
              ? " — holder can't act here, claim released → ready"
              : r.meta.status === "hold"
                ? " — out of attempts, on hold for the human"
                : "";
        return okText(
          `reviewed ${id}: ${verdict}${needs_human ? " (needs the human's call — never auto-accepted)" : ""}${where}` +
            warnLines(r),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "bounce",
    {
      description:
        "Deprecated alias, one release only — a bounce is `review` with verdict `issues` now: " +
        "use review(id, \"issues\", note, summary, findings, ask_human). Same rules: the holder fixes, " +
        "a dead or outgrown holder's claim goes to ready, a holder on another machine is left untouched, " +
        "and after 2 issues verdicts in a row the item stays in review for the human.",
      inputSchema: {
        id: z.string(),
        reason: z.string(),
        summary: z.string(),
        findings: z.array(reviewFinding).optional(),
        ask_human: askHuman,
      },
    },
    async ({ id, reason, summary, findings, ask_human }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.bounce(id, s, reason, summary, findings, ask_human);
        const m = r.meta;
        const where =
          m.status === "in_progress"
            ? "in_progress (holder fixes and resubmits)"
            : m.status === "ready"
              ? `ready — claim released${m.tier ? ` (tier ${m.tier})` : ""}`
              : `${m.status} — out of attempts, the human decides`;
        return okText(`bounced ${id} → ${where} (attempt ${m.attempts ?? 0})`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "handoff",
    {
      description:
        "Holder only, when stuck (same error twice, no progress, circling): STOP and hand the item to a fresh session. " +
        "problem = what fails (exact error); tried = what you attempted and why each failed; state = branch/files/what passes now; " +
        "next = your best guess for the next step. Written to ## Handoff, claim released (branches kept) → ready. " +
        "Counts as a failed attempt: after escalate_after attempts the tier goes up; at max_attempts it waits for the human.",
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
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.handoff(id, s, { problem, tried, state, next });
        const m = r.meta;
        return okText(
          `handed off ${id} → ${m.status} (attempt ${m.attempts ?? 0}${m.tier ? `, tier ${m.tier}` : ""}) — end this task now`,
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
        "Change a DRAFT's scope — only after the human moved it back to draft (that is the go-ahead). " +
        "touches replaces the task file's **Touches:** line (list every repo: path, old and new); " +
        "add_acceptance appends checklist items. reason says why. Planners only (tier standard/heavy). " +
        "It stays a draft: tell the human to approve the new scope. Never on ready/in-progress work.",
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
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.rescope(id, s, { touches, addAcceptance: add_acceptance, reason });
        return okText(`rescoped ${id} → ${r.path} (still draft — the human approves)`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "flag_drop",
    {
      description:
        "Ask the human to drop this task — flag it with a reason; the human decides (drop or keep). " +
        "Use for stale, superseded, duplicated or wrong work — any status but done/dropped, claimed or not. " +
        "Advisory only: nothing changes until the human acts. Not for being stuck on your own claim — handoff instead.",
      inputSchema: { id: z.string(), reason: z.string() },
    },
    async ({ id, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        await o.flagDrop(id, s, reason);
        return okText(`flagged ${id} for drop — the human decides`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "dispatch_block",
    {
      description:
        "Self-eject an item you hold from auto-dispatch: sets dispatch_blocked with your reason, " +
        "so the dispatcher never picks it again until the human runs 'te dispatch unblock' " +
        "(the only way back — an agent cannot unblock). Holder only, reason required; " +
        "the block lands in the human's inbox. Status and claim are untouched. " +
        "For ordinary cases prefer release (hand the item back → ready), handoff (stuck on this " +
        "attempt) or flag_drop (the task itself is wrong) — dispatch_block is only for " +
        "'keep the task but never auto-dispatch it'.",
      inputSchema: { id: z.string(), reason: z.string().min(1) },
    },
    async ({ id, reason }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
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
        "Rewrite a DRAFT — any of: title, summary, acceptance (replaces the whole checklist), touches " +
        "(the **Touches:** line), depends_on, parent (\"\" clears), feature (draft epics only — the feature this plan delivers; \"\" clears), relates, found_by (ids of items where the problem was found; [] clears), targets, tier (any clears), domains, " +
        "checks (replaces the ## Checks section; [] or null clears), " +
        "sections ({\"## Heading\": new body}; ## Artifacts/Notes/Review/Evidence/Walkthrough/Handoff/Log/History are managed — refused). " +
        "Only drafts: for anything else ask the human to move it back to draft first (that is the go-ahead). " +
        "reason says why. Planner tiers only (standard/heavy). It stays a draft — the human approves the new version.",
      inputSchema: {
        id: z.string(),
        reason: z.string(),
        title: z.string().optional(),
        summary: z.string().optional(),
        acceptance: z.array(z.string()).optional(),
        touches: z.array(z.string()).optional(),
        depends_on: z.array(z.string()).optional(),
        parent: z.string().optional(),
        /** draft epics only: the feature this plan delivers ("" clears) */
        feature: z.string().optional(),
        relates: z.array(z.string()).optional(),
        found_by: z.array(z.string()).optional(),
        targets: z.array(z.string()).optional(),
        tier: z.enum(["light", "standard", "heavy", "any"]).optional(),
        domains: z.array(z.string()).optional(),
        sections: z.record(z.string(), z.string()).optional(),
        checks: z.array(checkInput).nullable().optional(),
      },
    },
    async ({ id, reason, title, summary, acceptance, touches, depends_on, parent, feature, relates, found_by, targets, tier, domains, sections, checks }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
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
        return okText(`edited ${id}${r.path ? ` → ${r.path}` : ""} (still draft — the human approves)`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "vet",
    {
      description:
        "Check a draft proposed by a light-tier session (hello lists them) — you must be a higher tier. " +
        "Read it: is the scope clear, acceptance checkable, Touches right, tier sensible? verdict ok|issues with a note. " +
        "Under autonomy: solo an ok approves it (→ ready); otherwise it marks it vetted for the human.",
      inputSchema: { id: z.string(), verdict: z.enum(["ok", "issues"]), note: z.string().optional() },
    },
    async ({ id, verdict, note }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.vet(id, s, verdict, note);
        return okText(`vetted ${id}: ${verdict}${r.approved ? " → ready (autonomy: solo)" : ""}`);
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "propose",
    {
      description:
        "Create draft items for the human to approve (agents cannot set other statuses). " +
        "In a task-folder workspace each item becomes <project>/TASK-NN-<slug>.md (epics: PHASE-NN-…, " +
        "ideas: IDEA-NN-… — source documents an agent can be asked to plan from; never claimed) " +
        "from the standard template — give acceptance criteria an agent can check and the repos/paths it touches. " +
        "checks adds a ## Checks section: machine commands ({name, repo, run, timeout?, expect_exit?}) te verify runs in their repo — " +
        "repo must be named in touches. " +
        "Every task needs at least one domain — give them in domains, or they are inferred from title/touches/summary; " +
        "a fix (type `bug`, or fix/bug/defect/regression words in title or summary) always gets the `bug` domain. " +
        "depends_on/parent/relates may use #N for the N-th (0-based) earlier item of the same call; " +
        "relates links an item to its sources (e.g. the idea(s) it was generated from) — reference only. " +
        "found_by lists the item ids where the problem this item fixes was found — reference only, never ordering. " +
        "tier = the least capable model that can do it (light: mechanical/one-file; standard: normal feature/fix; heavy: cross-cutting/design-heavy). " +
        "Drafts proposed by a light-tier session wait for a stronger session's vet.",
      inputSchema: {
        items: z.array(
          z.object({
            type: z.string().optional(),
            title: z.string(),
            project: z.string().optional(),
            targets: z.array(z.string()).optional(),
            depends_on: z.array(z.string()).optional(),
            parent: z.string().optional(),
            /** epics only: the feature this plan delivers — a feature id (never claimed, status derived) */
            feature: z.string().optional(),
            relates: z.array(z.string()).optional(),
            found_by: z.array(z.string()).optional(),
            summary: z.string().optional(),
            acceptance: z.array(z.string()).optional(),
            touches: z.array(z.string()).optional(),
            checks: z.array(checkInput).optional(),
            simple: z.string().optional(),
            domains: z.array(z.string()).optional(),
            /** minimum model tier to claim it: light | standard | heavy */
            tier: z.enum(["light", "standard", "heavy"]).optional(),
          }),
        ),
      },
    },
    async ({ items }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const { ids, files, ready } = await o.propose(items, s);
        return okText(
          (files.length
            ? ids.map((id, i) => `proposed ${id} → ${files[i]}`).join("\n")
            : `proposed ${ids.join(", ")}`) +
            (ready.length ? `\nready (autonomy: solo): ${ready.join(", ")}` : ""),
        );
      } catch (e) {
        return errFrom(e);
      }
    },
  );

  server.registerTool(
    "lesson",
    {
      description:
        "Share a hard-won lesson for a domain — {domain, text}: repo traps, build commands, " +
        "test rules the next agent needs. It goes to the inbox as a candidate — the human " +
        "accepts or rejects it; an accepted one becomes a `- date session — text` line in " +
        "lessons/<domain>.md that brief shows to whoever works that domain next. A repeat of " +
        "a line already there just updates its date. The domain must already exist — an " +
        "unknown one is refused. " +
        "Pass source when the lesson came out of a specific item — the inbox row links to it. " +
        "Lost time on a trap? Leave the lesson, don't make the next agent lose it too.",
      inputSchema: { domain: z.string(), text: z.string(), source: z.string().optional() },
    },
    async ({ domain, text, source }) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
        if (isToolResult(o)) return o;
        const r = await o.lesson(s, domain, text, source);
        return okText(
          r.merged
            ? `lesson for #${r.domain} already there — refreshed line ${r.merged}`
            : `lesson #${r.pending} for #${r.domain} waits in the inbox for the human`,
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
        "Fix one section of a repo's context card — {repo, section, text}: the card lives at " +
        "repos/<repo>.context.md (≤80 lines: what the repo is, structure, build, test, rules) " +
        "and brief shows it to whoever works that repo next. A command or path in the card " +
        "turned out wrong? Correct the section — don't let the next agent hit it. One section " +
        "per call; the daemon writes it and logs the change.",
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
        "Save a chat as a discussion: {title, project?, summary?, sections?, participants?, relates?, " +
        "transcript_text | transcript_path, domains?, redact?, sensitive?}. Writes " +
        "<project>/DISC-NN-<slug>.md with the distilled sections (Summary plus Participants, Context, " +
        "Key points, Decisions reached, Open questions, Guidelines, Actions — pass their bodies in " +
        "sections, or participants as a string list) and the raw transcript as " +
        "DISC-NN-<slug>.transcript.md, linked in ## Artifacts. A Claude Code JSONL transcript converts " +
        "to Markdown turns first. Tool calls and results land as one-line summaries — keep_raw: true " +
        "also writes the untouched export gzipped under ~/.teamengage/transcripts/ on this machine. " +
        "The transcript is secret-scanned: hits refuse the call and name the " +
        "lines, unless redact: true ([REDACTED] each) or sensitive: true (kept, tagged !sensitive). " +
        "The transcript goes into the plans git repo — the reply warns. Discussions are sources: " +
        "never claimed; tasks name them in relates to plan from them.",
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
        "Promote a line out of a discussion (TE-0160): {id: DISC-id, section: guidelines|decisions, " +
        "line, to: lesson|decision, domain?}. The line becomes a pending candidate — nothing enters " +
        "lessons/<domain>.md or decisions/ until the human settles it in the inbox or the web UI. " +
        "An approved lesson names the discussion; an approved decision becomes a D-record on it. " +
        "The discussion's ## Actions links the result either way.",
      inputSchema: {
        id: z.string(),
        section: z.enum(["guidelines", "decisions"]),
        line: z.string(),
        to: z.enum(["lesson", "decision"]),
        domain: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const s = session();
        if (isToolResult(s)) return s;
        const o = ops();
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
}
