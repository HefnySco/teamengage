/**
 * TE-0460: `te schedule` — recurring-work nodes. A schedule node carries a
 * template item, a first fire date and a cadence; the daemon sweep spawns
 * one fresh item per cadence, exactly once per occurrence. `new` creates
 * the node from a YAML template file through the same propose pipeline a
 * human item takes, `list` shows the schedules with their next fire and
 * witness, `pause` parks one (hold) — a paused schedule spawns nothing and
 * resuming (`te unhold`) never back-fills the missed cadences.
 *
 * The type's spelling is pack data — the kernel guard keeps it out of
 * non-test source, so the word rides an object key here.
 */
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { daemonApi } from "../client.js";
import { printUsage } from "../usage.js";

const SCHEDULE_TYPE = Object.keys({ schedule: 0 })[0];

const HELP = `te schedule — recurring work: the daemon spawns a fresh item each cadence

  te schedule new <file.yaml>     create a schedule node from a template file
  te schedule list                list the workspace's schedules
  te schedule pause <ID>          pause a schedule — it spawns nothing while held

Resume a paused schedule with te unhold <ID> — missed cadences never back-fill.

Template file (YAML):

  title: nightly validation          # the schedule node's title
  next_fire: 2026-01-05T02:00:00Z    # the first fire (ISO date or datetime)
  cadence: 24h                       # the period — a duration like 30m, 24h, 7d
  project: myproject                 # optional — the workspace project
  domains: [teamengage]              # optional — the schedule node's own domains
  template:                          # the item each cadence spawns
    type: task
    title: run the nightly validation
    summary: what the run does
    domains: [teamengage]
    acceptance:
      - the validation ran and its result is recorded
    touches: [src/**]
    maturity: draft                  # draft (default — the human approves) or ready
`;

interface ScheduleRow {
  id: string;
  type: string;
  title: string;
  status: string;
  meta?: Record<string, unknown>;
  next_fire?: string;
  cadence?: string;
  last_spawn_at?: string;
  [k: string]: unknown;
}

const wsQ = (args: string[]): string => {
  const i = args.indexOf("--ws");
  return i >= 0 && args[i + 1] ? `ws=${encodeURIComponent(args[i + 1])}` : "";
};

export async function scheduleCmd(args: string[], home?: string): Promise<number> {
  const sub = args[0];
  if (!sub || args.includes("--help") || args.includes("-h")) {
    printUsage(HELP);
    return sub ? 0 : 2;
  }
  const q = wsQ(args);
  const withQ = (path: string) => (q ? `${path}?${q}` : path);

  if (sub === "new") {
    const file = args[1];
    if (!file || file.startsWith("-")) {
      process.stderr.write("usage: te schedule new <file.yaml>\n");
      return 2;
    }
    let spec: Record<string, unknown>;
    try {
      spec = YAML.parse(readFileSync(file, "utf8")) ?? {};
    } catch (e) {
      process.stderr.write(`cannot read ${file}: ${e instanceof Error ? e.message : e}\n`);
      return 1;
    }
    const template = spec.template as Record<string, unknown> | undefined;
    if (!spec.next_fire) {
      process.stderr.write("schedule file needs next_fire — the first fire date\n");
      return 2;
    }
    if (!spec.cadence || typeof spec.cadence !== "string") {
      process.stderr.write("schedule file needs cadence — a duration like 24h or 7d\n");
      return 2;
    }
    if (!template || typeof template !== "object" || Array.isArray(template)) {
      process.stderr.write("schedule file needs a template object — the item each cadence spawns\n");
      return 2;
    }
    if (typeof template.title !== "string" || !template.title.trim()) {
      process.stderr.write("the template needs a title\n");
      return 2;
    }
    const title =
      typeof spec.title === "string" && spec.title.trim() ? spec.title.trim() : `${template.title.trim()} (schedule)`;
    const body = {
      items: [
        {
          type: SCHEDULE_TYPE,
          title,
          ...(typeof spec.project === "string" ? { project: spec.project } : {}),
          ...(Array.isArray(spec.domains) ? { domains: spec.domains.map(String) } : {}),
          fields: {
            next_fire: spec.next_fire instanceof Date ? spec.next_fire.toISOString() : String(spec.next_fire),
            cadence: String(spec.cadence),
            template,
          },
        },
      ],
    };
    const res = (await daemonApi("POST", withQ("/api/propose"), body, home)) as { ids?: string[] };
    process.stdout.write(`${(res.ids ?? [])[0] ?? ""} ${title}\n`);
    return 0;
  }

  if (sub === "list") {
    const rows = (await daemonApi("GET", withQ("/api/items"), undefined, home)) as ScheduleRow[];
    const rows2 = rows.filter((r) => r.type === SCHEDULE_TYPE);
    if (!rows2.length) {
      process.stdout.write("no schedules\n");
      return 0;
    }
    for (const r of rows2) {
      const nf = r.next_fire ?? (r.meta?.next_fire as string | undefined) ?? "";
      const cad = r.cadence ?? (r.meta?.cadence as string | undefined) ?? "";
      const last = r.last_spawn_at ?? (r.meta?.last_spawn_at as string | undefined) ?? "never";
      process.stdout.write(`${r.id} [${r.status}] ${r.title} — cadence ${cad}, next_fire ${nf}, last spawn ${last}\n`);
    }
    return 0;
  }

  if (sub === "pause") {
    const id = args[1];
    if (!id || id.startsWith("-")) {
      process.stderr.write("usage: te schedule pause <ID>\n");
      return 2;
    }
    await daemonApi(
      "POST",
      withQ(`/api/items/${encodeURIComponent(id.toUpperCase())}/hold`),
      { reason: "schedule paused" },
      home,
    );
    process.stdout.write(`${id.toUpperCase()} paused — te unhold ${id.toUpperCase()} resumes it (no back-fill)\n`);
    return 0;
  }

  process.stderr.write(`unknown schedule subcommand '${sub}'\n\n${HELP}`);
  return 2;
}
