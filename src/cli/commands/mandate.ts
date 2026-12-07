import { daemonApi } from "../client.js";

/**
 * `te mandate` — the human's lever on mandate records (TE-0593 / DC4).
 * propose stores a proposal (state `proposed`); confirm/pause/resume/end/ack
 * are the lifecycle. Powered actions take `--mandate M-NNNN` on approve,
 * answer, accept, reject, hold and `te dispatch block|unblock`.
 */

const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const VALUE_FLAGS = new Set([
  "--request",
  "--scope",
  "--powers",
  "--budget-max-runs",
  "--budget-max-hours",
  "--budget-max-cost",
  "--stop-no-progress",
  "--escalate",
  "--reason",
  "--ws",
]);
const positional = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (VALUE_FLAGS.has(args[i])) i++;
    } else out.push(args[i]);
  }
  return out;
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};

interface MandateView {
  id: string;
  request: string;
  scope: string;
  powers: string[];
  budget?: { max_runs?: number; max_hours?: number; max_cost?: number };
  stop?: { no_progress?: number };
  escalate?: string[];
  state: string;
  runs: number;
  cost: number;
  created_by?: { session?: string };
  created_at?: string;
  confirmed_at?: string;
  ended_at?: string;
  ended_reason?: string;
  notice?: string;
}

const line = (m: MandateView): string => {
  const budget = [
    m.budget?.max_runs !== undefined ? `runs≤${m.budget.max_runs}` : "",
    m.budget?.max_hours !== undefined ? `hours≤${m.budget.max_hours}` : "",
    m.budget?.max_cost !== undefined ? `cost≤${m.budget.max_cost}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const stop =
    m.stop?.no_progress !== undefined ? `  stop: no_progress≤${m.stop.no_progress}` : "";
  return (
    `${m.id} [${m.state}] ${m.request}\n` +
    `  scope: ${m.scope}  powers: ${m.powers.join(",")}` +
    `${m.escalate?.length ? `  escalate: ${m.escalate.join(",")}` : ""}` +
    `${budget ? `  budget: ${budget}` : ""}${stop}` +
    `  used: ${m.runs} run(s), cost ${m.cost}` +
    `${m.ended_reason ? `  ended: ${m.ended_reason}` : ""}\n`
  );
};

const num = (raw: string | undefined, flag: string): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    process.stderr.write(`te mandate propose: ${flag} needs a positive number — got '${raw}'\n`);
    return Number.NaN;
  }
  return n;
};

export async function mandateListCmd(args: string[], home?: string): Promise<number> {
  const r = (await daemonApi("GET", `/api/mandates${wsQ(args)}`, undefined, home)) as {
    mandates?: MandateView[];
  };
  const list = r.mandates ?? [];
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
    return 0;
  }
  if (!list.length) {
    process.stdout.write("no mandates\n");
    return 0;
  }
  for (const m of list) process.stdout.write(line(m));
  return 0;
}

export async function mandateShowCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write("usage: te mandate show <M-NNNN> [--json]\n");
    return 2;
  }
  const m = (await daemonApi(
    "GET",
    `/api/mandates/${encodeURIComponent(id.toUpperCase())}${wsQ(args)}`,
    undefined,
    home,
  )) as MandateView;
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(m, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(line(m));
  return 0;
}

export async function mandateProposeCmd(args: string[], home?: string): Promise<number> {
  const request = opt(args, "--request");
  const scope = opt(args, "--scope");
  const powersRaw = opt(args, "--powers");
  if (!request || !scope || !powersRaw) {
    process.stderr.write(
      "usage: te mandate propose --request \"<text>\" --scope <selector> --powers a,b,c " +
        "[--budget-max-runs n] [--budget-max-hours h] [--budget-max-cost n] " +
        "[--stop-no-progress n] [--escalate a,b|all] [--ws <name>]\n",
    );
    return 2;
  }
  const budget: Record<string, number> = {};
  const maxRuns = num(opt(args, "--budget-max-runs"), "--budget-max-runs");
  const maxHours = num(opt(args, "--budget-max-hours"), "--budget-max-hours");
  const maxCost = num(opt(args, "--budget-max-cost"), "--budget-max-cost");
  if ([maxRuns, maxHours, maxCost].some(Number.isNaN)) return 2;
  if (maxRuns !== undefined) budget.max_runs = maxRuns;
  if (maxHours !== undefined) budget.max_hours = maxHours;
  if (maxCost !== undefined) budget.max_cost = maxCost;
  const stopRaw = opt(args, "--stop-no-progress");
  let stop: Record<string, number> | undefined;
  if (stopRaw !== undefined) {
    const n = num(stopRaw, "--stop-no-progress");
    if (Number.isNaN(n)) return 2;
    if (n !== undefined && Number.isInteger(n)) stop = { no_progress: n };
  }
  const escalateRaw = opt(args, "--escalate");
  const escalate = escalateRaw
    ? escalateRaw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)
    : undefined;
  try {
    const r = (await daemonApi(
      "POST",
      `/api/mandates${wsQ(args)}`,
      {
        request,
        scope,
        powers: powersRaw.split(",").map((x) => x.trim()).filter(Boolean),
        ...(Object.keys(budget).length ? { budget } : {}),
        ...(stop ? { stop } : {}),
        ...(escalate?.length ? { escalate } : {}),
      },
      home,
    )) as { mandate?: MandateView };
    const m = r.mandate;
    process.stdout.write(
      `${m?.id ?? "mandate"} proposed — the human confirms it before it can be used ` +
        `(te mandate confirm ${m?.id ?? "<id>"})\n`,
    );
    return 0;
  } catch (e) {
    process.stderr.write(`te mandate propose: ${(e as Error).message}\n`);
    return 2;
  }
}

/** `te mandate <sub> …` — list/show/propose and the human's lifecycle levers. */
export async function mandateCmd(args: string[], home?: string): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "list":
    case "ls":
      return mandateListCmd(rest, home);
    case "show":
      return mandateShowCmd(rest, home);
    case "propose":
      return mandateProposeCmd(rest, home);
    case "confirm":
    case "pause":
    case "resume":
    case "end":
    case "ack":
      return mandateLeverCmd(sub, rest, home);
    default:
      process.stderr.write(
        "usage: te mandate list|show <M-NNNN>|propose --request … --scope … --powers …|confirm|pause|resume|end|ack <M-NNNN>\n",
      );
      return 2;
  }
}

export async function mandateLeverCmd(
  lever: "confirm" | "pause" | "resume" | "end" | "ack",
  args: string[],
  home?: string,
): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write(`usage: te mandate ${lever} <M-NNNN> [--reason <text>]\n`);
    return 2;
  }
  const reason = opt(args, "--reason");
  try {
    const r = (await daemonApi(
      "POST",
      `/api/mandates/${encodeURIComponent(id.toUpperCase())}/${lever}${wsQ(args)}`,
      reason ? { reason } : {},
      home,
    )) as { mandate?: MandateView };
    const m = r.mandate;
    process.stdout.write(`${m?.id ?? id.toUpperCase()} → ${m?.state ?? lever}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`te mandate ${lever}: ${(e as Error).message}\n`);
    return 2;
  }
}
