import { KERNEL_PHASES } from "../../core/pack/schema.js";
import { stripTrailer } from "../../core/files/records.js";
import {
  BATCH_KIND_GROWN,
  type Batch,
  type BatchCloseReason,
  type BatchHeld,
  type BatchMember,
} from "../../core/batch/batch.js";

export interface BatchReportCost {
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  usd?: number;
}

export interface BatchReportEntry {
  id: string;
  title: string;
  final_state: string;
  reason: string;
  source?: string;
  depth?: number;
  commits: string[];
  cost?: BatchReportCost;
}

export type BatchReport = {
  version: 1;
  generated_at: string;
  done: BatchReportEntry[];
  in_review: BatchReportEntry[];
  waiting: BatchReportEntry[];
  failed: BatchReportEntry[];
  skipped: BatchReportEntry[];
  grown: BatchReportEntry[];
  held: BatchReportEntry[];
  close_reason: BatchCloseReason;
};

export interface BatchReportItem {
  id: string;
  title: string;
  status: string;
  phase?: string;
  terminal: boolean;
  awaiting: boolean;
  human_question: boolean;
  dispatch_blocked: boolean;
  evidence: string;
}

export type BatchReportItemFor = (id: string) => BatchReportItem | undefined;
export type BatchCloseReporter = (batch: Batch) => BatchReport;

const evidenceLines = (evidence: string): string[] => evidence.split(/\r\n|[\r\n\u2028\u2029]/);

function reportCost(evidence: string): BatchReportCost | undefined {
  const models = new Set<string>();
  let tokens_in = 0;
  let tokens_out = 0;
  let usd_micros = 0;
  let has_tokens_in = false;
  let has_tokens_out = false;
  let has_usd = false;
  let seen = false;
  for (const raw of evidenceLines(evidence)) {
    const line = stripTrailer(raw).trim();
    const match = /^- cost:\s*(.+)$/.exec(line);
    if (!match) continue;
    seen = true;
    for (const part of match[1].trim().split(/\s+/)) {
      if (part.startsWith("in=")) {
        const value = Number(part.slice(3));
        if (Number.isFinite(value)) {
          tokens_in += value;
          has_tokens_in = true;
        }
      } else if (part.startsWith("out=")) {
        const value = Number(part.slice(4));
        if (Number.isFinite(value)) {
          tokens_out += value;
          has_tokens_out = true;
        }
      } else if (part.startsWith("usd=")) {
        const value = Number(part.slice(4));
        if (Number.isFinite(value)) {
          usd_micros += Math.round(value * 1_000_000);
          has_usd = true;
        }
      } else if (part) {
        models.add(part);
      }
    }
  }
  if (!seen) return undefined;
  const cost: BatchReportCost = {};
  if (models.size === 1) cost.model = [...models][0];
  if (has_tokens_in) cost.tokens_in = tokens_in;
  if (has_tokens_out) cost.tokens_out = tokens_out;
  if (has_usd) cost.usd = usd_micros / 1_000_000;
  return Object.keys(cost).length ? cost : undefined;
}

function reportCommits(evidence: string): string[] {
  const commits: string[] = [];
  for (const raw of evidenceLines(evidence)) {
    const line = stripTrailer(raw).trim();
    const match = /^- commit\s+(.+)$/.exec(line);
    if (!match) continue;
    const parts = match[1].trim().split(/\s+/);
    let commit = parts[0];
    if (parts[1] === "+" && parts[2]) commit += ` + ${parts[2]}`;
    if (commit) commits.push(commit);
  }
  return commits;
}

function reportEntry(
  member: BatchMember | BatchHeld,
  item: BatchReportItem | undefined,
): BatchReportEntry {
  const entry: BatchReportEntry = {
    id: member.id,
    title: item?.title ?? member.id,
    final_state: item?.status ?? "missing",
    reason: member.reason,
    commits: reportCommits(item?.evidence ?? ""),
  };
  if ("source" in member && member.source !== undefined) entry.source = member.source;
  if ("depth" in member && member.depth !== undefined) entry.depth = member.depth;
  const cost = reportCost(item?.evidence ?? "");
  if (cost !== undefined) entry.cost = cost;
  return entry;
}

type ReportSectionName = "done" | "in_review" | "waiting" | "failed" | "skipped";

function sectionOf(item: BatchReportItem | undefined): ReportSectionName {
  if (item?.phase === KERNEL_PHASES[4]) return "done";
  if (item?.phase === KERNEL_PHASES[3]) return "in_review";
  if (item?.awaiting === true || item?.human_question === true) return "waiting";
  if (item === undefined || item.terminal || item.dispatch_blocked) return "failed";
  return "skipped";
}

export function buildBatchReport(batch: Batch, itemFor: BatchReportItemFor): BatchReport {
  const report: BatchReport = {
    version: 1,
    generated_at: batch.closed_at ?? "",
    done: [],
    in_review: [],
    waiting: [],
    failed: [],
    skipped: [],
    grown: [],
    held: [],
    close_reason: batch.closed_reason ?? "manual",
  };
  for (const member of batch.members) {
    const item = itemFor(member.id);
    const entry = reportEntry(member, item);
    report[sectionOf(item)].push(entry);
    if (member.kind === BATCH_KIND_GROWN) report.grown.push({ ...entry });
  }
  for (const held of batch.held) {
    report.held.push(reportEntry(held, itemFor(held.id)));
  }
  return report;
}

export function batchReportNotice(batch: Batch): string {
  return `batch ${batch.id} closed (${batch.closed_reason ?? "manual"}) — read the morning report`;
}
