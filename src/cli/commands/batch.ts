import { daemonApi } from "../client.js";
import {
  BATCH_KIND_GROWN,
  BATCH_KIND_SEED,
  BATCH_STATE_CLOSED,
  type Batch,
} from "../../core/batch/batch.js";

/**
 * `te batch` — the human's lever on batch records (TEO-0020 / DISC-26).
 * The chat proposes the night's set; the human inspects it, confirms it,
 * edits membership while it is live, closes it and reads the morning report.
 * Batch ids convert case; they never refuse for case.
 */

const opt = (args: string[], name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const VALUE_FLAGS = new Set(["--ws", "--reason", "--words"]);

const positional = (args: string[]) => {
  const out: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index].startsWith("--")) {
      if (VALUE_FLAGS.has(args[index])) index++;
    } else out.push(args[index]);
  }
  return out;
};

const wsQ = (args: string[]) => {
  const workspace = opt(args, "--ws");
  return workspace ? `?ws=${encodeURIComponent(workspace)}` : "";
};

const batchId = (raw: string) => raw.trim().toUpperCase();
const itemId = (raw: string) => raw.trim().toUpperCase();

const endRulesText = (batch: Batch): string => {
  const rules = [`on_empty ${batch.end_rules.on_empty ? "yes" : "no"}`];
  if (batch.end_rules.until) rules.unshift(`until ${batch.end_rules.until}`);
  if (batch.end_rules.max_failures !== undefined) rules.push(`max_failures ${batch.end_rules.max_failures}`);
  if (batch.end_rules.max_questions !== undefined) rules.push(`max_questions ${batch.end_rules.max_questions}`);
  return rules.join(" · ");
};

const batchLine = (batch: Batch): string => {
  const seedCount = batch.members.filter((member) => member.kind === BATCH_KIND_SEED).length;
  const grownCount = batch.members.filter((member) => member.kind === BATCH_KIND_GROWN).length;
  return (
    `${batch.id} [${batch.state}] members ${batch.members.length} ` +
    `(${seedCount} seeds, ${grownCount} grown), held ${batch.held.length}\n` +
    `  end: ${endRulesText(batch)}  limits: max_grown ${batch.limits.max_grown}, max_depth ${batch.limits.max_depth}`
  );
};

const memberLine = (member: Batch["members"][number]): string =>
  `  ${member.id} [${member.kind}] depth ${member.depth}${member.source ? ` from ${member.source}` : ""} — ${member.reason}`;

const batchDetail = (batch: Batch): string => {
  const lines = [
    batchLine(batch),
    `  seeds: ${batch.seeds.map((seedEntry) => `${seedEntry.id} — ${seedEntry.reason}`).join("; ")}`,
    "  members:",
    ...(batch.members.length ? batch.members.map(memberLine) : ["  -"]),
  ];
  if (batch.held.length) {
    lines.push("  held:");
    for (const entry of batch.held) {
      lines.push(
        `    ${entry.id}${entry.source ? ` from ${entry.source}` : ""}${entry.depth !== undefined ? ` depth ${entry.depth}` : ""} — ${entry.reason}`,
      );
    }
  }
  if (batch.human_words) lines.push(`  human words: ${batch.human_words}`);
  if (batch.closed_reason) lines.push(`  close: ${batch.closed_reason} at ${batch.closed_at ?? "-"}`);
  if (batch.history.length) {
    lines.push("  history:");
    for (const entry of batch.history) {
      lines.push(
        `    ${entry.at} ${entry.action} ${entry.member}${entry.reason ? ` — ${entry.reason}` : ""}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
};

const apiBatch = async (id: string, args: string[], home?: string): Promise<Batch> =>
  (await daemonApi(
    "GET",
    `/api/batches/${encodeURIComponent(batchId(id))}${wsQ(args)}`,
    undefined,
    home,
  )) as Batch;

export async function batchListCmd(args: string[], home?: string): Promise<number> {
  try {
    const reply = (await daemonApi("GET", `/api/batches${wsQ(args)}`, undefined, home)) as {
      batches?: Batch[];
    };
    const batches = reply.batches ?? [];
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify(batches, null, 2)}\n`);
      return 0;
    }
    if (!batches.length) {
      process.stdout.write("no batches\n");
      return 0;
    }
    for (const batch of batches) process.stdout.write(`${batchLine(batch)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`te batch list: ${(error as Error).message}\n`);
    return 2;
  }
}

export async function batchShowCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write("usage: te batch show <B-NNNN> [--json] [--ws <name>]\n");
    return 2;
  }
  try {
    const batch = await apiBatch(id, args, home);
    process.stdout.write(args.includes("--json") ? `${JSON.stringify(batch, null, 2)}\n` : batchDetail(batch));
    return 0;
  } catch (error) {
    process.stderr.write(`te batch show: ${(error as Error).message}\n`);
    return 2;
  }
}

export async function batchConfirmCmd(args: string[], home?: string): Promise<number> {
  const [id, ...rest] = positional(args);
  if (!id) {
    process.stderr.write("usage: te batch confirm <B-NNNN> [words…|--words <text>] [--ws <name>]\n");
    return 2;
  }
  const words = (opt(args, "--words") ?? rest.join(" ")).trim();
  try {
    const reply = (await daemonApi(
      "POST",
      `/api/batches/${encodeURIComponent(batchId(id))}/confirm${wsQ(args)}`,
      words ? { words } : {},
      home,
    )) as { batch?: Batch };
    const batch = reply.batch;
    process.stdout.write(`${batch?.id ?? batchId(id)} → ${batch?.state ?? "?"}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`te batch confirm: ${(error as Error).message}\n`);
    return 2;
  }
}

export async function batchMemberCmd(
  op: "add" | "remove",
  args: string[],
  home?: string,
): Promise<number> {
  const [id, member, ...rest] = positional(args);
  if (!id || !member) {
    process.stderr.write(`usage: te batch ${op} <B-NNNN> <ITEM> [reason…|--reason <text>] [--ws <name>]\n`);
    return 2;
  }
  const reason = (opt(args, "--reason") ?? rest.join(" ")).trim();
  if (op === "add" && !reason) {
    process.stderr.write(`te batch add: a reason is required — why does ${itemId(member)} run in this batch\n`);
    return 2;
  }
  try {
    const reply = (await daemonApi(
      "POST",
      `/api/batches/${encodeURIComponent(batchId(id))}/members${wsQ(args)}`,
      { op, id: itemId(member), ...(reason ? { reason } : {}) },
      home,
    )) as { batch?: Batch };
    const batch = reply.batch;
    process.stdout.write(
      `${batch?.id ?? batchId(id)} members: ${batch?.members.length ?? "?"} — ${op === "add" ? "added" : "removed"} ${itemId(member)}\n`,
    );
    return 0;
  } catch (error) {
    process.stderr.write(`te batch ${op}: ${(error as Error).message}\n`);
    return 2;
  }
}

export async function batchCloseCmd(args: string[], home?: string): Promise<number> {
  const [id, ...rest] = positional(args);
  if (!id) {
    process.stderr.write("usage: te batch close <B-NNNN> [reason|--reason <reason>] [--ws <name>]\n");
    return 2;
  }
  const reason = (opt(args, "--reason") ?? rest.join(" ")).trim();
  try {
    const reply = (await daemonApi(
      "POST",
      `/api/batches/${encodeURIComponent(batchId(id))}/close${wsQ(args)}`,
      reason ? { reason } : {},
      home,
    )) as { batch?: Batch };
    const batch = reply.batch;
    process.stdout.write(
      `${batch?.id ?? batchId(id)} → ${batch?.state ?? "?"}${batch?.closed_reason ? ` (${batch.closed_reason})` : ""}\n`,
    );
    return 0;
  } catch (error) {
    process.stderr.write(`te batch close: ${(error as Error).message}\n`);
    return 2;
  }
}

const reportEntryLine = (entry: unknown): string => {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return `  ${String(entry)}`;
  const row = entry as Record<string, unknown>;
  const head = [row.id, row.final_state ?? row.status, row.title]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .map(String)
    .join(" ");
  const details: string[] = [];
  if (row.reason) details.push(String(row.reason));
  if (Array.isArray(row.commits) && row.commits.length) details.push(`commits ${row.commits.map(String).join(", ")}`);
  if (row.cost !== undefined) {
    details.push(
      `cost ${row.cost && typeof row.cost === "object" ? JSON.stringify(row.cost) : String(row.cost)}`,
    );
  }
  return `  ${head || JSON.stringify(row)}${details.length ? ` — ${details.join(" · ")}` : ""}`;
};

const reportText = (report: Record<string, unknown>): string => {
  const lines: string[] = [];
  for (const [section, value] of Object.entries(report)) {
    if (Array.isArray(value)) {
      lines.push(`${section}:`);
      if (value.length) lines.push(...value.map(reportEntryLine));
      else lines.push("  -");
    } else if (value && typeof value === "object") {
      lines.push(`${section}: ${JSON.stringify(value)}`);
    } else {
      lines.push(`${section}: ${String(value)}`);
    }
  }
  return lines.join("\n");
};

export async function batchReportCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write("usage: te batch report <B-NNNN> [--json] [--ws <name>]\n");
    return 2;
  }
  try {
    const batch = await apiBatch(id, args, home);
    if (batch.state !== BATCH_STATE_CLOSED) {
      process.stderr.write(`te batch report: ${batch.id} is ${batch.state} — the report exists after close\n`);
      return 2;
    }
    if (!batch.report) {
      process.stdout.write(`${batch.id} closed — no report stored\n`);
      return 0;
    }
    process.stdout.write(
      args.includes("--json")
        ? `${JSON.stringify(batch.report, null, 2)}\n`
        : `${batch.id} report\n${reportText(batch.report)}\n`,
    );
    return 0;
  } catch (error) {
    process.stderr.write(`te batch report: ${(error as Error).message}\n`);
    return 2;
  }
}

/** `te batch <sub> …` — list/show/confirm/add/remove/close/report. */
export async function batchCmd(args: string[], home?: string): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "list":
    case "ls":
      return batchListCmd(rest, home);
    case "show":
      return batchShowCmd(rest, home);
    case "confirm":
      return batchConfirmCmd(rest, home);
    case "add":
    case "remove":
      return batchMemberCmd(sub, rest, home);
    case "close":
      return batchCloseCmd(rest, home);
    case "report":
      return batchReportCmd(rest, home);
    default:
      process.stderr.write(
        "usage: te batch list|show <B-NNNN>|confirm <B-NNNN>|add <B-NNNN> <ITEM> <reason…>|remove <B-NNNN> <ITEM>|close <B-NNNN>|report <B-NNNN>\n",
      );
      return 2;
  }
}
