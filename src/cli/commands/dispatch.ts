import { daemonApi, ensureDaemon } from "../client.js";
import { printUsage } from "../usage.js";
import { teCommand } from "../../core/address/te-command.js";

const DISPATCH_HELP = `te dispatch — the daemon's per-item agent launcher

  te dispatch on [--max <n>] [--filter <expr>]     start dispatching (human only)
  te dispatch set [--max <n>] [--filter <expr>]    update max issues or filter
  te dispatch off                                  stop starting new items
  te dispatch status                               live state — issues, filter, matches, runs
  te dispatch report [--json]                      what each agent does now, next picks, human waits
  te dispatch reviewer-conflicts [--json]          list grouped reviewer-selection questions
  te dispatch reviewer-select <entry> <choice>     answer one grouped question (choice r1, r2… or human)

Forced levers (human only):
  te dispatch pause [--kill] [reason]              stop new starts; --kill stops running children too
  te dispatch resume                               lift a pause ('on' also does)
  te dispatch block <id> <reason>                  keep one item out of dispatch until unblock
  te dispatch unblock <id>                         clear a blocked item
  te dispatch push <id> [--now]                   queue one item — admitted past the filter, clears on claim;
                                                 --now starts it on the next tick even past max_issues
  te dispatch unpush <id>                          clear a pushed item
  te dispatch reset <id>                           clear the item's tried/fix/failure memory
  te dispatch reset-role <coder|reviewer>          clear a role's automatic down state at once
  te dispatch stop <id> [--release] [--block [reason]]  stop one running child, keep its WIP; --release frees its claim; --block also blocks it

Options:
  --max <n>        max active local issues (dispatches + live local in_progress claims)
  --filter <expr>  item selector (e.g. "SE-01xx:inreview, Plan PL-1032:ready, -SE-0105";
                   "" clears it — a blank filter admits NOTHING new, and
                   dispatch refuses to turn on while the filter is blank)
  --ws <name>      workspace name

Configure defaults in workspace.yaml (falls back to ~/.teamengage/machine.yaml run:):

  dispatch:
    enabled: false
    max_issues: 2
    filter: "SE-01xx:inreview, Plan PL-1032:ready"

Logs: ~/.teamengage/runs/<workspace>/dispatch-<item>-<mode>-*.log
`;

interface DispatchStatusResponse {
  enabled: boolean;
  max_issues: number;
  max_sessions: number;
  online_issues: number;
  live_sessions: number;
  filter: string;
  matched: Array<{ id: string; mode: string; status: string; title: string; blocked?: boolean; pushed?: boolean }>;
  pushed?: string[];
  push_now?: string[];
  running: Array<{ id: string; mode: string; role: string; pid: number; started_at: string; now?: boolean }>;
  agents: Array<{ role: string; tier?: string; command: string }>;
  agents_ready: boolean;
  failures: Record<string, number>;
  why_idle?: string | null;
  paused?: string | null;
  /** TE-0707: roles marked down by three failed runs in a row */
  role_downs?: Array<{ role: string; cause: string; since: string; retries: number; next_retry_at: string }>;
}

interface ReviewerConflictEntry {
  id: string;
  cause: string;
  coder_model?: string;
  item_ids: string[];
  reviewers: Array<{ option: string; label: string; reason: string; command: string }>;
  options: Array<{ id: string; kind: "agent" | "human"; label: string }>;
}

interface ReviewerSelectionResponse {
  item_ids: string[];
  selection: { kind: "agent" | "human"; agent?: string; model?: string };
}

interface DispatchReportResponse {
  generated_at: string;
  workspace: string;
  enabled: boolean;
  paused: string | null;
  max_issues: number;
  online_issues: number;
  cap_over: boolean;
  live_sessions: number;
  filter: string;
  agents_ready: boolean;
  why_idle: string | null;
  warnings: string[];
  running: Array<{
    id: string;
    title: string;
    mode: string;
    role: string;
    agent?: string;
    model?: string;
    pid: number;
    started_at: string;
    elapsed_ms: number;
    last_activity_at?: string;
    last_activity_age_ms?: number;
    last_line?: string;
    files_changed: Array<{ resource: string; branch?: string; files: string[] }>;
    last_check: { check: string; passed: boolean; at: string; commit: string; actor?: string } | null;
    attempts: number;
    max_attempts: number;
    stuck: boolean;
    stuck_reasons: string[];
    now?: boolean;
  }>;
  next: Array<{ id: string; mode: string; title: string; agent?: string; model?: string; reasons?: string[] }>;
  waiting_human: Array<{ id: string; title: string; kind: string; detail: string }>;
  failures: Record<string, number>;
  item_failures: Array<{ id: string; failures: number }>;
  blocks: Array<{ id: string; reason: string; at: string; by?: string }>;
  agents: Array<{ role: string; tier?: string; command: string }>;
  role_downs?: Array<{ role: string; cause: string; since: string; retries: number; next_retry_at: string }>;
}

function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function ageText(ms: number | undefined): string {
  if (ms === undefined) return "unknown";
  return `${elapsedText(ms)} ago`;
}

/** TE-0590: the STE text form of GET /api/dispatch/report — one block per agent. */
function formatReport(report: DispatchReportResponse): string {
  const state = `${report.enabled ? "on" : "off"}${report.paused !== null ? ` · paused${report.paused ? `: ${report.paused}` : ""}` : ""}`;
  const head =
    `dispatch report · ${report.workspace} · ${state} · issues ${report.online_issues}/${report.max_issues}` +
    `${report.filter ? ` · filter: ${report.filter}` : ""}\n`;
  const out: string[] = [head];
  if (!report.running.length) {
    out.push("agents: none running\n");
  } else {
    out.push(`agents (${report.running.length}):\n`);
    for (const run of report.running) {
      const who = [run.agent, run.model].filter(Boolean).join(" · ");
      out.push(
        `  ${run.id} "${run.title}" — ${run.role} · ${run.mode}${run.now ? " --now" : ""}` +
          `${who ? ` · ${who}` : ""} · pid ${run.pid} · elapsed ${elapsedText(run.elapsed_ms)}` +
          ` · last activity ${ageText(run.last_activity_age_ms)}\n`,
      );
      if (run.last_line) out.push(`    last: ${run.last_line}\n`);
      for (const changed of run.files_changed) {
        const shown = changed.files.slice(0, 8);
        const more = changed.files.length - shown.length;
        out.push(
          `    files${changed.branch ? ` (${changed.branch})` : ""}: ${changed.resource}: ` +
            `${shown.join(", ")}${more > 0 ? ` +${more} more` : ""}\n`,
        );
      }
      if (run.last_check) {
        out.push(
          `    check: ${run.last_check.check} — ${run.last_check.passed ? "ok" : "not ok"}` +
            ` · ${run.last_check.at}${run.last_check.actor ? ` · ${run.last_check.actor}` : ""}\n`,
        );
      }
      out.push(`    attempts ${run.attempts}/${run.max_attempts}\n`);
      if (run.stuck) {
        for (const reason of run.stuck_reasons) out.push(`    STUCK: ${reason}\n`);
      }
    }
  }
  if (report.next.length) {
    out.push(`next (${report.next.length}):\n`);
    report.next.forEach((pick, i) => {
      const who = [pick.agent, pick.model].filter(Boolean).join(" · ");
      out.push(
        `  ${i + 1}. ${pick.id} "${pick.title}" — ${pick.mode}${who ? ` · ${who}` : ""}` +
          `${pick.reasons?.length ? ` — ${pick.reasons.join("; ")}` : ""}\n`,
      );
    });
  }
  if (report.waiting_human.length) {
    out.push(`waiting on you (${report.waiting_human.length}):\n`);
    for (const wait of report.waiting_human) {
      out.push(`  ${wait.id} "${wait.title}" — ${wait.kind}: ${wait.detail}\n`);
    }
  }
  const failureBits = Object.entries(report.failures).map(([role, n]) => `${role} ${n}`);
  for (const item of report.item_failures) failureBits.push(`${item.id} ${item.failures}`);
  if (failureBits.length) out.push(`failures: ${failureBits.join(" · ")}\n`);
  for (const block of report.blocks) {
    out.push(`block: ${block.id} — ${block.reason}${block.by ? ` (by ${block.by})` : ""}\n`);
  }
  for (const down of report.role_downs ?? []) {
    out.push(
      `role ${down.role} down: ${down.cause} — since ${down.since.slice(0, 16).replace("T", " ")},` +
        ` next retry ${down.next_retry_at.slice(0, 16).replace("T", " ")}` +
        `${down.retries ? ` · ${down.retries} probe failure(s)` : ""}\n`,
    );
  }
  if (report.why_idle) out.push(`idle: ${report.why_idle}\n`);
  return out.join("");
}

function readOption(args: string[], flagName: string): { present: boolean; value?: string } {
  const index = args.indexOf(flagName);
  if (index === -1) return { present: false };
  return { present: true, value: args[index + 1] };
}

function formatStatusSummary(status: DispatchStatusResponse): string {
  const runningText = status.running.length
    ? ` · running: ${status.running.map((entry) => `${entry.id} (${entry.mode}${entry.now ? " --now" : ""})`).join(", ")}`
    : "";
  const filterText = status.filter ? ` · filter: ${status.filter}` : "";
  const pushedText = status.pushed?.length ? ` · pushed: ${status.pushed.join(", ")}` : "";
  const idleText = status.why_idle ? ` · ${status.why_idle}` : "";
  return (
    `dispatch ${status.enabled ? "on" : "off"} · issues ${status.online_issues}/${status.max_issues}` +
    ` · sessions ${status.live_sessions}${filterText}${pushedText}${idleText}${runningText}\n`
  );
}

export async function dispatchCmd(args: string[], home?: string): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    printUsage(DISPATCH_HELP);
    return sub ? 0 : 2;
  }
  const wsOpt = readOption(args, "--ws");
  const wsQuery = wsOpt.present && wsOpt.value ? `?ws=${encodeURIComponent(wsOpt.value)}` : "";
  await ensureDaemon(home);

  if (sub === "status") {
    const status = (await daemonApi(
      "GET",
      `/api/dispatch${wsQuery}`,
      undefined,
      home,
    )) as DispatchStatusResponse;
    process.stdout.write(formatStatusSummary(status));
    process.stdout.write(
      `  matched (${status.matched.length}): ${
        status.matched.length
          ? status.matched
              .map((entry) => `${entry.id} (${entry.mode}${entry.blocked ? " blocked" : ""}${entry.pushed ? " pushed" : ""})`)
              .join(", ")
          : "none"
      }\n`,
    );
    for (const agent of status.agents) {
      const failCount = status.failures[agent.role];
      process.stdout.write(
        `  ${agent.role}${agent.tier ? ` (${agent.tier})` : ""}: ${agent.command}${
          failCount ? ` — ${failCount} consecutive failure(s)` : ""
        }\n`,
      );
    }
    for (const down of status.role_downs ?? []) {
      process.stdout.write(
        `  role ${down.role} down: ${down.cause} — since ${down.since.slice(0, 16).replace("T", " ")},` +
          ` next retry ${down.next_retry_at.slice(0, 16).replace("T", " ")}` +
          `${down.retries ? ` · ${down.retries} probe failure(s)` : ""}\n`,
      );
    }
    return 0;
  }

  // TE-0590: the read-only report — GET /api/dispatch/report, STE text or --json
  if (sub === "report") {
    try {
      const report = (await daemonApi(
        "GET",
        `/api/dispatch/report${wsQuery}`,
        undefined,
        home,
      )) as DispatchReportResponse;
      if (args.includes("--json")) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatReport(report));
      }
      return 0;
    } catch (e) {
      process.stderr.write(`te dispatch report: ${(e as Error).message}\n`);
      return 2;
    }
  }

  // TE-0873: the reviewer-conflict inbox entries and the human's grouped answer
  if (sub === "reviewer-conflicts") {
    try {
      const reply = (await daemonApi(
        "GET",
        `/api/dispatch/reviewer-conflicts${wsQuery}`,
        undefined,
        home,
      )) as { reviewer_conflicts: ReviewerConflictEntry[] };
      const conflicts = reply.reviewer_conflicts ?? [];
      if (args.includes("--json")) {
        process.stdout.write(`${JSON.stringify(conflicts, null, 2)}\n`);
        return 0;
      }
      if (!conflicts.length) {
        process.stdout.write("reviewer conflicts: none\n");
        return 0;
      }
      process.stdout.write(`reviewer conflicts (${conflicts.length}):\n`);
      for (const conflict of conflicts) {
        process.stdout.write(
          `  ${conflict.id} — ${conflict.item_ids.length} item(s): ${conflict.item_ids.join(", ")}` +
            ` — coder model ${conflict.coder_model ?? "undeclared"}\n`,
        );
        for (const reviewer of conflict.reviewers) {
          process.stdout.write(`    ${reviewer.option} ${reviewer.label} — ${reviewer.reason}\n`);
        }
        process.stdout.write(`    human review personally\n`);
        const select = `dispatch reviewer-select ${conflict.id} <choice>`;
        process.stdout.write(`    use: ${wsOpt.value ? teCommand(select, wsOpt.value) : `te ${select}`}\n`);
      }
      return 0;
    } catch (e) {
      process.stderr.write(`te dispatch reviewer-conflicts: ${(e as Error).message}\n`);
      return 2;
    }
  }

  if (sub === "reviewer-select") {
    const positional: string[] = [];
    for (let index = 1; index < args.length; index++) {
      if (args[index] === "--ws") {
        index++;
      } else if (!args[index].startsWith("--")) {
        positional.push(args[index]);
      }
    }
    const [entry, choice] = positional;
    if (!entry || !choice) {
      process.stderr.write("te dispatch reviewer-select: pass <entry> <choice>\n");
      return 2;
    }
    try {
      const reply = (await daemonApi(
        "POST",
        `/api/dispatch/reviewer-selection${wsQuery}`,
        { entry, choice },
        home,
      )) as ReviewerSelectionResponse;
      const selected = reply.selection.kind === "human"
        ? "personal review"
        : `reviewer ${reply.selection.agent ?? "?"}${reply.selection.model ? ` — model ${reply.selection.model}` : ""}`;
      process.stdout.write(
        `${selected} selected for ${reply.item_ids.length} item(s): ${reply.item_ids.join(", ")}\n`,
      );
      return 0;
    } catch (e) {
      process.stderr.write(`te dispatch reviewer-select: ${(e as Error).message}\n`);
      return 2;
    }
  }

  // TE-0209: forced correction levers — positional args after the flags
  // TE-0593: --mandate rides block/unblock (the two mandate powers here)
  const valueFlags = new Set(["--ws", "--mandate"]);
  const positional = args.slice(1).filter((a, i, arr) => {
    if (valueFlags.has(a)) return false;
    if (i > 0 && valueFlags.has(arr[i - 1])) return false;
    return !a.startsWith("--");
  });
  if (
    sub === "pause" ||
    sub === "resume" ||
    sub === "block" ||
    sub === "unblock" ||
    sub === "push" ||
    sub === "unpush" ||
    sub === "reset" ||
    sub === "reset-role" ||
    sub === "stop"
  ) {
    const kill = args.includes("--kill");
    const mandateOpt = readOption(args, "--mandate");
    const mandate =
      mandateOpt.present && mandateOpt.value?.trim()
        ? { mandate: mandateOpt.value.trim().toUpperCase() }
        : {};
    if (mandateOpt.present && sub !== "block" && sub !== "unblock") {
      process.stderr.write(`te dispatch ${sub}: --mandate only rides block/unblock\n`);
      return 2;
    }
    let payload: Record<string, unknown>;
    let confirm: string;
    if (sub === "pause") {
      const reason = positional.join(" ").trim();
      payload = reason || kill ? { pause: { ...(reason ? { reason } : {}), kill } } : { pause: true };
      confirm = `dispatch paused${reason ? `: ${reason}` : ""}${kill ? " — running children killed" : ""}`;
    } else if (sub === "resume") {
      payload = { resume: true };
      confirm = "dispatch resumed";
    } else {
      const id = positional[0];
      if (!id) {
        process.stderr.write(`te dispatch ${sub}: pass ${sub === "reset-role" ? "a role name" : "an item id"}\n`);
        return 2;
      }
      if (sub === "block") {
        const reason = positional.slice(1).join(" ").trim();
        if (!reason) {
          process.stderr.write('te dispatch block: pass a reason — block <id> "why"\n');
          return 2;
        }
        payload = { block: { id, reason, ...mandate } };
        confirm = `${id} blocked from dispatch: ${reason}`;
      } else if (sub === "unblock") {
        payload = { unblock: { id, ...mandate } };
        confirm = `${id} unblocked`;
      } else if (sub === "push") {
        const now = args.includes("--now");
        payload = { push: { id, ...(now ? { now: true } : {}) } };
        confirm = `${id} pushed to dispatch${now ? " — starts on the next tick, over the cap" : ""}`;
      } else if (sub === "unpush") {
        payload = { unpush: { id } };
        confirm = `${id} unpushed`;
      } else if (sub === "stop") {
        const release = args.includes("--release");
        const block = args.includes("--block");
        const reason = positional.slice(1).join(" ").trim();
        if (block && !reason) {
          process.stderr.write('te dispatch stop --block: pass a reason — stop <id> --block "why"\n');
          return 2;
        }
        payload = {
          stop: { id, release, ...(block ? { block: true, reason } : {}) },
        };
        confirm = `${id} stopped${release ? " — claim released" : ""}${block ? ` — blocked: ${reason}` : ""}`;
      } else if (sub === "reset-role") {
        payload = { reset_role: id };
        confirm = `role ${id.toLowerCase()} down state cleared`;
      } else {
        payload = { reset: { id } };
        confirm = `${id} dispatch memory cleared`;
      }
    }
    try {
      await daemonApi("POST", `/api/dispatch${wsQuery}`, payload, home);
      process.stdout.write(`${confirm}\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`te dispatch ${sub}: ${(e as Error).message}\n`);
      return sub === "stop" && (e as { status?: number }).status === 404 ? 1 : 2;
    }
  }

  if (sub === "on" || sub === "off" || sub === "set") {
    const maxOpt = readOption(args, "--max");
    const filterOpt = readOption(args, "--filter");
    const payload: Record<string, unknown> = {};
    if (sub !== "set") {
      payload.enabled = sub === "on";
    }
    if (maxOpt.present) {
      const parsed = Number(maxOpt.value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        process.stderr.write("te dispatch: --max must be an integer >= 1\n");
        return 2;
      }
      payload.max_issues = parsed;
    }
    if (filterOpt.present) {
      if (filterOpt.value === undefined) {
        process.stderr.write("te dispatch: --filter needs an expression\n");
        return 2;
      }
      payload.filter = filterOpt.value;
    }
    if (sub === "set" && Object.keys(payload).length === 0) {
      process.stderr.write("te dispatch set: pass --max <n> and/or --filter <expr>\n");
      return 2;
    }
    try {
      const status = (await daemonApi(
        "POST",
        `/api/dispatch${wsQuery}`,
        payload,
        home,
      )) as DispatchStatusResponse;
      process.stdout.write(formatStatusSummary(status));
      return 0;
    } catch (e) {
      process.stderr.write(`te dispatch: ${(e as Error).message}\n`);
      return 2;
    }
  }

  process.stderr.write(`te dispatch: unknown '${sub}'\n\n`);
  printUsage(DISPATCH_HELP);
  return 2;
}
