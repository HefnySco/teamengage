import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { daemonApi } from "../client.js";
import { printUsage } from "../usage.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { liveBody } from "../../core/files/records.js";
import {
  TEAM_LESSON_DOMAIN,
  allPendingLessons,
  lessonEntries,
  lessonTextOf,
  memoryTextKey,
  pendingLessons,
  recordPendingLesson,
  revivePendingLesson,
  type LessonScope,
  type PendingLesson,
} from "../../core/files/lessons.js";
import { memoryReviewAfterMsOf, planMemoryImport, type MemoryProposal } from "../../import/memory.js";
import { scanFolder } from "../../import/scan.js";

/**
 * `te memory` (TE-0607 / RL3) — the human's seat over every memory
 * record: lessons, preferences, facts and rules. `list` shows the
 * pending proposals and the stored records; `show` prints one record
 * with its version history diff; `approve`/`drop`/`edit` settle a
 * proposal; `retire` marks a stored record so it is never delivered
 * again — GET /agent/rule/<id> still prints it with its mark.
 */

const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const flag = (args: string[], n: string) => args.includes(n);
const positional = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) i++;
    else out.push(args[i]);
  }
  return out;
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};

const MEMORY_HELP = `te memory — the records every agent remembers: lessons, preferences, facts, rules

  te memory list [--kind k] [--all] [--json]   pending proposals, then stored records;
                                       --all adds expired and settled proposals
  te memory show <id|n>                one record or proposal — version, scope, diff
  te memory approve <n> [--drop <line>] [--reason <text>]
                                       accept pending proposal n (a supersedes
                                       proposal becomes the record's next version)
  te memory drop <n> [--reason <text>] reject pending proposal n
  te memory edit <n> <text…>           rewrite a pending proposal's text
  te memory revive <#domain:n|n>       bring an expired proposal back to pending
  te memory retire <id> <reason…>      stop delivering a record — it stays
                                       readable, marked retired
  te memory confirm <#domain:n>        re-confirm a preference/fact past
                                       review — clears (unconfirmed)
  te memory import <dir> [--apply]     read Claude Code memory files —
                                       dry run prints the proposals,
                                       --apply queues them for the human
  te memory bind-apps [--apply --all|--from <file>] [--ws w]
                                       propose Apps for live records with
                                       no apps binding — dry run prints
                                       the list, --apply writes the
                                       confirmed bindings (human only)
  --ws <name>        pick a workspace
  --json             machine-readable output
`;

interface PendingView {
  n: number;
  domain: string;
  kind: string;
  text: string;
  by: string;
  at: string;
  source?: string;
  /** TE-0588 / MM6: the review date an imported project memory carries */
  review_by?: string;
  scope?: Record<string, string[]>;
  see?: string;
  supersedes?: string;
  update?: { id: string; version: number; from: string; to: string };
  /** TE-0775: settled states — open proposals never carry it */
  state?: string;
  expired_at?: string;
  expire_reason?: string;
}

interface RecordView {
  id: string;
  domain: string;
  n: number;
  kind: string;
  version: number;
  text: string;
  scope?: Record<string, string[]>;
  see?: string;
  at: string;
  retired?: string;
  diff?: { from: string; to: string };
}

interface ShowView {
  record?: RecordView;
  pending?: PendingView;
}

const scopeText = (scope?: LessonScope | Record<string, string[]>): string => {
  if (!scope) return "";
  const parts = Object.entries(scope)
    .filter((e): e is [string, string[]] => Array.isArray(e[1]) && e[1].length > 0)
    .map(([axis, ids]) => `${axis}:${ids.join(",")}`);
  return parts.length ? ` (${parts.join(" ")})` : "";
};

function printPending(p: PendingView | PendingLesson): string {
  const update = "update" in p ? p.update : undefined;
  const bits = [`pending #${p.domain}:${p.n}`, p.kind ?? "lesson", `by ${p.by}`];
  if (p.supersedes) bits.push(`→ ${update ? `${update.id} v${update.version}` : p.supersedes}`);
  if (p.see) bits.push(`see:${p.see}`);
  if (p.review_by) bits.push(`review_by ${p.review_by}`);
  if (p.source) bits.push(`from ${p.source}`);
  if (p.state === "expired") {
    bits.push(
      `expired${p.expired_at ? ` ${p.expired_at}` : ""}${p.expire_reason ? ` — ${p.expire_reason}` : ""}`,
    );
  } else if (p.state && p.state !== "open") {
    bits.push(p.state);
  }
  return `${bits.join(" ")} ${p.text}${scopeText(p.scope)}`;
}

function printRecord(r: RecordView): string {
  const bits = [r.id, r.kind, `v${r.version}`];
  if (r.retired) bits.push(`retired: ${r.retired}`);
  if (r.see) bits.push(`see:${r.see}`);
  return `${bits.join(" ")} ${r.text}${scopeText(r.scope)}`;
}

export async function memoryCmd(args: string[], home?: string): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    printUsage(MEMORY_HELP);
    return sub ? 0 : 2;
  }
  const json = flag(rest, "--json");
  const pos = positional(rest);
  try {
    switch (sub) {
      case "list": {
        const kind = opt(rest, "--kind");
        const all = flag(rest, "--all");
        const q = [
          kind ? `kind=${encodeURIComponent(kind)}` : "",
          opt(rest, "--ws") ? `ws=${encodeURIComponent(opt(rest, "--ws")!)}` : "",
        ]
          .filter(Boolean)
          .join("&");
        const r = (await daemonApi("GET", `/api/memory${q ? `?${q}` : ""}`, undefined, home)) as {
          pending: PendingView[];
          records: RecordView[];
        };
        // TE-0775: --all adds the proposals the open list hides — expired
        // ones with their reason, and the approved/rejected settled ones
        let settled: PendingLesson[] = [];
        if (all) {
          const { plansDir } = await memoryWorkspace(rest, home);
          settled = (await allPendingLessons(plansDir)).filter((p) => p.state !== "open");
        }
        if (json) {
          process.stdout.write(
            `${JSON.stringify(all ? { ...r, settled } : r, null, 2)}\n`,
          );
          return 0;
        }
        if (r.pending.length) {
          process.stdout.write("pending proposals:\n");
          for (const p of r.pending) process.stdout.write(`  ${printPending(p)}\n`);
        }
        const expired = settled.filter((p) => p.state === "expired");
        const done = settled.filter((p) => p.state !== "expired");
        if (expired.length) {
          process.stdout.write(`${r.pending.length ? "\n" : ""}expired proposals:\n`);
          for (const p of expired) process.stdout.write(`  ${printPending(p)}\n`);
        }
        if (done.length) {
          process.stdout.write(`${r.pending.length || expired.length ? "\n" : ""}settled proposals:\n`);
          for (const p of done) process.stdout.write(`  ${printPending(p)}\n`);
        }
        if (r.records.length) {
          process.stdout.write(
            `${r.pending.length || expired.length || done.length ? "\n" : ""}records:\n`,
          );
          for (const rec of r.records) process.stdout.write(`  ${printRecord(rec)}\n`);
        }
        if (!r.pending.length && !r.records.length && !settled.length) {
          process.stdout.write("no memory records\n");
        }
        return 0;
      }
      case "show": {
        const id = pos[0];
        if (!id) {
          process.stderr.write("usage: te memory show <#domain:n|pending-n> [--ws w]\n");
          return 2;
        }
        const r = (await daemonApi(
          "GET",
          `/api/memory/show?id=${encodeURIComponent(id)}${wsQ(rest)}`,
          undefined,
          home,
        )) as ShowView;
        if (json) {
          process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
          return 0;
        }
        if (r.pending) {
          process.stdout.write(`pending #${r.pending.n} — ${printPending(r.pending)}\n`);
          if (r.pending.update) {
            process.stdout.write(
              `  update: ${r.pending.update.id} → v${r.pending.update.version}\n  - ${r.pending.update.from}\n  + ${r.pending.update.to}\n`,
            );
          }
          return 0;
        }
        const rec = r.record!;
        process.stdout.write(`${printRecord(rec)}\n`);
        process.stdout.write(`  at: ${rec.at}\n`);
        if (rec.diff) {
          process.stdout.write(`  - ${rec.diff.from}\n  + ${rec.diff.to}\n`);
        }
        return 0;
      }
      case "approve":
      case "drop": {
        const n = Number(pos[0]);
        if (!Number.isInteger(n) || n < 1) {
          process.stderr.write(`usage: te memory ${sub} <pending-n> [--drop <line>] [--reason <text>] [--ws w]\n`);
          return 2;
        }
        const verdict = sub === "approve" ? "approved" : "rejected";
        const drop = opt(rest, "--drop");
        const reason = opt(rest, "--reason");
        const r = (await daemonApi(
          "POST",
          `/api/lessons/pending/${n}${wsQ(rest)}`,
          {
            verdict,
            ...(drop !== undefined ? { drop: Number(drop) } : {}),
            ...(reason !== undefined ? { reason } : {}),
          },
          home,
        )) as { verdict?: string; updated?: string };
        process.stdout.write(
          r.updated
            ? `pending #${n} approved — ${r.updated} is now its next version\n`
            : `pending #${n} ${r.verdict ?? verdict}\n`,
        );
        return 0;
      }
      case "edit": {
        const n = Number(pos[0]);
        const text = pos.slice(1).join(" ");
        if (!Number.isInteger(n) || n < 1 || !text.trim()) {
          process.stderr.write("usage: te memory edit <pending-n> <new text> [--ws w]\n");
          return 2;
        }
        await daemonApi("POST", `/api/memory/edit${wsQ(rest)}`, { n, text }, home);
        process.stdout.write(`pending #${n} text updated\n`);
        return 0;
      }
      case "revive": {
        const [code, text] = await runMemoryRevive(
          rest,
          (m, p, b) => daemonApi(m, p, b, home),
          process.env,
          home,
        );
        (code ? process.stderr : process.stdout).write(text);
        return code;
      }
      case "retire": {
        const id = pos[0];
        const reason = pos.slice(1).join(" ");
        if (!id || !reason.trim()) {
          process.stderr.write("usage: te memory retire <#domain:n> <reason> [--ws w]\n");
          return 2;
        }
        const r = (await daemonApi(
          "POST",
          `/api/memory/retire${wsQ(rest)}`,
          { id, reason },
          home,
        )) as { id?: string };
        process.stdout.write(`${r.id ?? id} retired\n`);
        return 0;
      }
      case "import":
        return await memoryImport(rest, home);
      case "bind-apps": {
        const [code, text] = await runMemoryBindApps(
          rest,
          (m, p, b) => daemonApi(m, p, b, home),
          process.env,
        );
        (code ? process.stderr : process.stdout).write(text);
        return code;
      }
      case "confirm": {
        const id = pos[0];
        if (!id) {
          process.stderr.write("usage: te memory confirm <#domain:n> [--ws w]\n");
          return 2;
        }
        const r = (await daemonApi(
          "POST",
          `/api/memory/confirm${wsQ(rest)}`,
          { id },
          home,
        )) as { id?: string };
        process.stdout.write(`${r.id ?? id} confirmed\n`);
        return 0;
      }
      default:
        process.stderr.write(`unknown memory command '${sub}'\n\n${MEMORY_HELP}`);
        return 2;
    }
  } catch (e) {
    const err = e as Error & { code?: string };
    process.stderr.write(`te memory ${sub}: ${err.message}\n`);
    return 1;
  }
}

/**
 * Core of `te memory revive` (TE-0775). `api` and `env` are injected so a
 * test runs it without a daemon. An agent session never revives — te run
 * and the agent protocol set TE_SESSION, the same guard backfill uses.
 */
export async function runMemoryRevive(
  args: string[],
  api: (m: string, p: string, b?: unknown) => Promise<unknown>,
  env: Record<string, string | undefined>,
  home?: string,
): Promise<[number, string]> {
  const ref = positional(args)[0];
  if (!ref) return [2, "usage: te memory revive <#domain:n|n> [--ws <name>]\n"];
  if (env.TE_SESSION) {
    return [1, "FORBIDDEN: memory revive is for the human — an agent session may not run it\n"];
  }
  const wsc = (await api(
    "GET",
    `/api/workspace${opt(args, "--ws") ? `?ws=${encodeURIComponent(opt(args, "--ws")!)}` : ""}`,
  )) as { root: string };
  const ws = resolveWorkspace(wsc.root, { home });
  try {
    const p = await revivePendingLesson(ws.plansDir, ref, new Date().toISOString());
    return [0, `pending #${p.domain}:${p.n} revived — back to pending\n`];
  } catch (e) {
    return [1, `te memory revive: ${(e as Error).message}\n`];
  }
}

/** The workspace's plans dir + config — the daemon names the workspace, the CLI reads its files. */
async function memoryWorkspace(
  args: string[],
  home?: string,
): Promise<{ plansDir: string; reviewAfterMs: number }> {
  const wsc = (await daemonApi(
    "GET",
    `/api/workspace${opt(args, "--ws") ? `?ws=${encodeURIComponent(opt(args, "--ws")!)}` : ""}`,
    undefined,
    home,
  )) as { root: string };
  const ws = resolveWorkspace(wsc.root, { home });
  return { plansDir: ws.plansDir, reviewAfterMs: memoryReviewAfterMsOf(ws.config.memory_review_after) };
}

/** Live records and open proposals keyed by memory text — the duplicate check remember() runs. */
async function memoryTextIndex(plansDir: string): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const p of await pendingLessons(plansDir)) {
    keys.set(memoryTextKey(p.text), `pending #${p.n}`);
  }
  for (const f of await readdir(join(plansDir, "lessons")).catch(() => [] as string[])) {
    if (!f.endsWith(".md")) continue;
    const domain = f.slice(0, -3);
    for (const { n, rec } of await lessonEntries(plansDir, domain)) {
      if (rec.fields.retired !== undefined) continue;
      keys.set(memoryTextKey(lessonTextOf(liveBody(rec))), `#${domain}:${n}`);
    }
  }
  return keys;
}

const preview = (text: string) => (text.length > 80 ? `${text.slice(0, 80)}…` : text);

/**
 * `te memory import <dir> [--apply] [--ws w]` (TE-0588 / MM6): read memory
 * files in the Claude Code format and plan the team-memory proposals they
 * become. Dry run is the default — it prints what would be proposed and
 * changes nothing; --apply queues each proposal in the pending queue for
 * the human, with its kind, source file and (for project memories) a
 * review_by date.
 */
async function memoryImport(args: string[], home?: string): Promise<number> {
  // --apply is a flag, not a value option — find the dir without skipping it
  const dir = args.find(
    (a, i) =>
      !a.startsWith("--") && args[i - 1] !== "--ws" && args[i - 1] !== "--json",
  );
  if (!dir) {
    process.stderr.write("usage: te memory import <dir> [--apply] [--ws <name>]\n");
    return 2;
  }
  // the review_after setting only shapes the printed review_by date — a
  // dry run still works with no daemon; --apply needs the workspace anyway
  let reviewAfterMs = memoryReviewAfterMsOf(undefined);
  try {
    reviewAfterMs = (await memoryWorkspace(args, home)).reviewAfterMs;
  } catch {
    /* no daemon or no workspace — the default 60d review horizon applies */
  }
  const plan = planMemoryImport(await scanFolder(dir), { reviewAfterMs });
  const extras = (p: MemoryProposal) =>
    `${p.reviewBy ? ` review_by ${p.reviewBy}` : ""} ← ${p.file}`;
  if (!flag(args, "--apply")) {
    process.stdout.write(`dry run — ${plan.proposals.length} proposal(s) from ${dir}:\n`);
    for (const p of plan.proposals) {
      process.stdout.write(`  + ${p.kind} "${preview(p.text)}"${extras(p)}\n`);
    }
    for (const s of plan.skipped) {
      process.stdout.write(`  skip ${s.file} — ${s.reason}\n`);
    }
    return 0;
  }
  const { plansDir } = await memoryWorkspace(args, home);
  const texts = await memoryTextIndex(plansDir);
  const now = new Date().toISOString();
  for (const p of plan.proposals) {
    const dup = texts.get(memoryTextKey(p.text));
    if (dup) {
      process.stdout.write(`  skip ${p.file} — duplicate of ${dup}\n`);
      continue;
    }
    const entry = {
      domain: TEAM_LESSON_DOMAIN,
      text: p.text,
      by: "memory-import",
      at: now,
      kind: p.kind,
      source: p.file,
      ...(p.reviewBy ? { review_by: p.reviewBy } : {}),
    } as unknown as Omit<PendingLesson, "n" | "state">;
    const n = await recordPendingLesson(plansDir, entry);
    texts.set(memoryTextKey(p.text), `pending #${n}`);
    process.stdout.write(`  pending #${TEAM_LESSON_DOMAIN}:${n} ${p.kind} "${preview(p.text)}"${extras(p)}\n`);
  }
  for (const s of plan.skipped) {
    process.stdout.write(`  skip ${s.file} — ${s.reason}\n`);
  }
  return 0;
}

/* --- bind-apps (TE-0787) -------------------------------------------------- */

interface BindAppsProposalView {
  ref: string;
  kind: string;
  apps: string[];
  item: string;
  text: string;
}

interface BindAppsPlan {
  proposals: BindAppsProposalView[];
  unbound: number;
}

interface BindAppsEntry {
  ref: string;
  kind: string;
  apps: string[];
}

/** One proposal line — the same shape `--from` parses back. */
const bindAppsLine = (p: BindAppsProposalView): string =>
  `bind ${p.ref} ${p.kind} apps:[${p.apps.join(",")}] item:${p.item} — ${preview(
    p.text.replace(/\s*\n\s*/g, " "),
  )}`;

/**
 * The `--from` file's grammar: `bind <ref> <kind> apps:[a,b] item:<id> —
 * <text>` per line; `#` comments and blank lines are ignored. The human
 * deletes lines they do not want and may edit the apps list.
 */
function parseBindAppsFile(text: string): { entries: BindAppsEntry[]; skipped: string[] } {
  const entries: BindAppsEntry[] = [];
  const skipped: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^bind\s+(\S+)\s+(\S+)\s+apps:\[([^\]]*)\]/.exec(line);
    const apps = m?.[3]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!m || !apps?.length) {
      skipped.push(line);
      continue;
    }
    entries.push({ ref: m[1], kind: m[2], apps });
  }
  return { entries, skipped };
}

/**
 * Core of `te memory bind-apps` (TE-0787). `api` and `env` are injected so
 * a test runs it without a daemon. Human only — an agent session
 * (TE_SESSION) is refused before any daemon call, dry run included.
 */
export async function runMemoryBindApps(
  args: string[],
  api: (m: string, p: string, b?: unknown) => Promise<unknown>,
  env: Record<string, string | undefined>,
): Promise<[number, string]> {
  if (env.TE_SESSION) {
    return [1, "FORBIDDEN: memory bind-apps is for the human — an agent session may not run it\n"];
  }
  const apply = flag(args, "--apply");
  const all = flag(args, "--all");
  const from = opt(args, "--from");
  if (apply && !all && !from) {
    return [
      2,
      "usage: te memory bind-apps --apply --all | --apply --from <file> [--ws <name>]\n",
    ];
  }
  const q = wsQ(args);
  const plan = (await api("GET", `/api/memory/bind-apps${q}`)) as BindAppsPlan;
  if (!apply) {
    const out = [`bind-apps dry run — ${plan.proposals.length} proposal(s), nothing written:`];
    for (const p of plan.proposals) out.push(`  ${bindAppsLine(p)}`);
    out.push(`${plan.unbound} record(s) with no proposal`);
    out.push(
      "apply the reviewed list:  te memory bind-apps --apply --all   or   --apply --from <file>",
    );
    return [0, `${out.join("\n")}\n`];
  }
  let entries: BindAppsEntry[];
  let skipped: string[] = [];
  if (all) {
    entries = plan.proposals.map((p) => ({ ref: p.ref, kind: p.kind, apps: p.apps }));
  } else if (from) {
    const parsed = parseBindAppsFile(await readFile(from, "utf8"));
    entries = parsed.entries;
    skipped = parsed.skipped;
  } else {
    entries = [];
  }
  if (!entries.length) {
    return [1, "bind-apps: no bindings to apply\n"];
  }
  const r = (await api("POST", `/api/memory/bind-apps${q}`, { entries })) as {
    bound?: { ref: string; apps: string[] }[];
    failed?: { ref: string; error: string }[];
  };
  const out: string[] = [];
  for (const b of r.bound ?? []) out.push(`  bound ${b.ref} apps:[${b.apps.join(",")}]`);
  for (const f of r.failed ?? []) out.push(`  failed ${f.ref} — ${f.error}`);
  for (const s of skipped) out.push(`  skipped unparseable line: ${s}`);
  out.push(`${r.bound?.length ?? 0} bound, ${r.failed?.length ?? 0} failed`);
  return [(r.failed?.length ?? 0) ? 1 : 0, `${out.join("\n")}\n`];
}
