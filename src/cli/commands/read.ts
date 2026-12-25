import { daemonApi } from "../client.js";
import { kitBehindLine } from "../../core/kit/update.js";
import { loadRegistry } from "../../core/config/config.js";
import { historyLine, type HistoryRow } from "../../core/index/history.js";
import { heldDetailLines } from "../../daemon/sync/sync.js";
import { READY_STATUS, DONE_STATUS, PARENT_FIELD } from "../pack.js";
import { metaTitleText } from "../../core/model/item.js";

/** Read commands (CL-0001): ls, show, graph, validate, status, inbox. */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};

const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `ws=${encodeURIComponent(w)}` : "";
};

interface ItemRow {
  id: string;
  status: string;
  /** TE-0656 / D-0044: the pack-declared display status where the type
   *  declares one — ls prints and counts it in place of the stored status */
  derived_status?: string;
  title?: string;
  /** TE-0815: document nodes carry `name` instead of `title` — the row
   *  falls back title → name → id through metaTitleText */
  name?: string;
  type?: string;
  parent?: string;
  domains?: string[];
  tier?: string;
  updated?: string;
  ready?: boolean;
  blocked?: boolean;
  claim?: { holder: string } | null;
}

/** TE-0357: the columns `te ls --fields` may print — the agent query's set. */
const LS_FIELDS = ["id", "status", "type", "title", PARENT_FIELD, "domains", "tier", "updated"];
const LS_PAGE = 50;

/** A `ws:ID` parent ref and a bare id mean the same child link. */
const refId = (ref?: string) =>
  ref === undefined ? "" : (ref.includes(":") ? ref.slice(ref.lastIndexOf(":") + 1) : ref).toUpperCase();

/** `label\tcount` rows, biggest first — `--count` prints these, no items. */
const countLines = (label: string, values: string[]): string[] => {
  const m = new Map<string, number>();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  const rows = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return [`${label}\tcount`, ...rows.map(([k, n]) => `${k}\t${n}`)];
};

/** One field's value for a tab-separated `--fields` row. */
const fieldValue = (i: ItemRow, f: string): string => {
  switch (f) {
    case "id": return i.id;
    case "status": return i.derived_status ?? i.status;
    case "type": return i.type ?? "";
    case "title": return metaTitleText(i);
    case PARENT_FIELD: return i.parent ?? "";
    case "domains": return (i.domains ?? []).map((d) => `#${d}`).join(" ");
    case "tier": return i.tier ?? "";
    case "updated": return i.updated ?? "";
    default: return "";
  }
};

const row = (i: ItemRow) => {
  const flags = [i.claim ? `held:${i.claim.holder}` : "", i.blocked ? "blocked" : i.ready ? READY_STATUS : ""]
    .filter(Boolean)
    .join(" ");
  return `${i.id} ${i.derived_status ?? i.status} "${metaTitleText(i)}"${flags ? `  ${flags}` : ""}`;
};

interface IdeaRow {
  id: string;
  title: string;
  idea_state?: string;
  idea_progress?: { done: number; total: number };
  idea_superseded?: boolean;
}

/** Table of ideas: id, title, state, done, total. Optional --state filter. */
export async function ideasCmd(args: string[], home?: string): Promise<number> {
  const q = ["type=idea", wsQ(args), opt(args, "--state") ? `state=${encodeURIComponent(opt(args, "--state")!)}` : ""]
    .filter(Boolean)
    .join("&");
  const items = (await daemonApi("GET", `/api/items?${q}`, undefined, home)) as IdeaRow[];
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return 0;
  }
  const rows = items.map((i) => [
    i.id,
    i.title,
    i.idea_state ?? "-",
    String(i.idea_progress?.done ?? 0),
    String(i.idea_progress?.total ?? 0),
    // TE-0406: a newer idea's supersedes names it, or every referrer closed
    // (capitalized label — the kernel guard forbids the lowercase status literal)
    i.idea_superseded ? "Superseded" : "",
  ]);
  const head = ["id", "title", "state", DONE_STATUS, "total", ""];
  const w = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const fmt = (r: string[]) => r.map((v, c) => v.padEnd(w[c])).join("  ").trimEnd();
  process.stdout.write(fmt(head) + "\n");
  for (const r of rows) process.stdout.write(fmt(r) + "\n");
  return 0;
}

export async function lsCmd(args: string[], home?: string): Promise<number> {
  const claimed = flag(args, "--claimed") ? "true" : flag(args, "--unclaimed") ? "false" : "";
  if (flag(args, "--claimed") && flag(args, "--unclaimed")) {
    process.stderr.write("usage: --claimed and --unclaimed exclude each other\n");
    return 2;
  }
  // --archived, `--archived all` or `--archived=all` → only / all archived
  const archivedEq = args.find((a) => a.startsWith("--archived="));
  const archivedNext = opt(args, "--archived");
  const archived = archivedEq
    ? archivedEq.slice("--archived=".length)
    : flag(args, "--archived")
      ? archivedNext && !archivedNext.startsWith("-")
        ? archivedNext
        : "true"
      : "";
  if (archived && !["true", "false", "all"].includes(archived)) {
    process.stderr.write(`usage: --archived [true|false|all], got "${archived}"\n`);
    return 2;
  }
  const q = [
    wsQ(args),
    opt(args, "--status") ? `status=${opt(args, "--status")}` : "",
    opt(args, "--state") ? `state=${opt(args, "--state")}` : "",
    opt(args, "--type") ? `type=${opt(args, "--type")}` : "",
    opt(args, "--project") ? `project=${opt(args, "--project")}` : "",
    opt(args, "--domain") ? `domain=${opt(args, "--domain")}` : "",
    opt(args, "--text") ? `text=${encodeURIComponent(opt(args, "--text")!)}` : "",
    opt(args, "--q") ? `q=${encodeURIComponent(opt(args, "--q")!)}` : "",
    opt(args, "--resource") ? `resource=${encodeURIComponent(opt(args, "--resource")!)}` : "",
    claimed ? `claimed=${claimed}` : "",
    archived ? `archived=${archived}` : "",
    flag(args, "--starred") ? "starred=true" : "",
  ]
    .filter(Boolean)
    .join("&");
  // TE-0357: the agent query's inputs — --parent keeps an epic's children,
  // --fields picks tab-separated columns, --count prints counts, --page pages
  const parentArg = opt(args, "--parent");
  const fieldsArg = opt(args, "--fields");
  const fields = fieldsArg?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
  const badField = fields.find((f) => !LS_FIELDS.includes(f));
  if (fieldsArg !== undefined && (!fields.length || badField !== undefined)) {
    process.stderr.write(`usage: --fields <${LS_FIELDS.join("|")}>[,…]\n`);
    return 2;
  }
  const pageArg = opt(args, "--page");
  const page = pageArg === undefined ? undefined : Number(pageArg);
  if (page !== undefined && (!Number.isInteger(page) || page < 1)) {
    process.stderr.write("usage: --page <N>\n");
    return 2;
  }
  const rows = (await daemonApi("GET", `/api/items${q ? `?${q}` : ""}`, undefined, home)) as ItemRow[];
  // row-level filters the daemon already returns on every item
  const heldBy = opt(args, "--held-by");
  if (flag(args, "--held-by") && (!heldBy || heldBy.startsWith("-"))) {
    process.stderr.write("usage: --held-by <name>\n");
    return 2;
  }
  const items = rows.filter(
    (i) =>
      (!flag(args, "--ready") || i.ready) &&
      (!flag(args, "--blocked") || i.blocked) &&
      (!heldBy || Boolean(i.claim?.holder?.includes(heldBy))) &&
      (parentArg === undefined || refId(i.parent) === refId(parentArg)),
  );
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return 0;
  }
  if (flag(args, "--count")) {
    const lines = countLines("status", items.map((i) => i.derived_status ?? i.status));
    if (opt(args, "--type") === undefined)
      lines.push(...countLines("type", items.map((i) => i.type ?? "")));
    for (const l of lines) process.stdout.write(l + "\n");
    return 0;
  }
  const from = page === undefined ? 0 : (page - 1) * LS_PAGE;
  const slice = page === undefined ? items : items.slice(from, from + LS_PAGE);
  for (const i of slice)
    process.stdout.write(
      (fields.length ? fields.map((f) => fieldValue(i, f)).join("\t") : row(i)) + "\n",
    );
  if (page !== undefined) {
    const a = slice.length ? from + 1 : 0;
    const b = from + slice.length;
    process.stdout.write(
      `rows ${a}-${b} of ${items.length}${b < items.length ? ` — page=${page + 1} for more` : ""}\n`,
    );
  }
  return 0;
}

export async function showCmd(args: string[], home?: string): Promise<number> {
  const id = args.find((a) => !a.startsWith("-"));
  if (!id) {
    process.stderr.write("usage: te show <ID>\n");
    return 2;
  }
  const b = (await daemonApi(
    "GET",
    `/api/items/${encodeURIComponent(id)}?${wsQ(args)}`,
    undefined,
    home,
  )) as {
    item: { meta: Record<string, unknown>; sections: { heading: string; body: string }[] };
    deps: Array<{ ref: string; status: string; outcome: string }>;
    relates?: Array<{ ref: string; status: string }>;
    found_by?: Array<{ ref: string; status: string }>;
    referenced_by?: Array<{ ref: string; status: string }>;
    decisions: Array<{ meta: { id: string; title: string }; conflicts?: string[]; provenance?: string }>;
    targets: Array<{ ref: string; kind: string; path?: string }>;
    source?: { path: string; text?: string; moved?: boolean; missing?: boolean };
  };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(b, null, 2) + "\n");
    return 0;
  }
  const m = b.item.meta;
  process.stdout.write(`${m.id} ${m.status} "${metaTitleText(m as { id: string })}" v${m.version}\n`);
  if (b.source) {
    const note = b.source.missing ? " (MISSING)" : b.source.moved ? " (moved)" : "";
    process.stdout.write(`source: ${b.source.path}${note}\n`);
    if (b.source.text) process.stdout.write(`\n${b.source.text.trimEnd()}\n`);
  }
  for (const s of b.item.sections) {
    if (s.body.trim()) process.stdout.write(`\n## ${s.heading}\n${s.body.trimEnd()}\n`);
  }
  for (const d of b.deps) process.stdout.write(`dep ${d.ref} ${d.status}\n`);
  for (const r of b.relates ?? []) process.stdout.write(`relates ${r.ref} ${r.status}\n`);
  for (const r of b.found_by ?? []) process.stdout.write(`found by ${r.ref} ${r.status}\n`);
  for (const r of b.referenced_by ?? []) process.stdout.write(`referenced by ${r.ref} ${r.status}\n`);
  for (const d of b.decisions)
    process.stdout.write(
      `decision ${d.meta.id}: ${d.meta.title}${d.provenance ?? ""}${d.conflicts?.length ? ` (conflicts with ${d.conflicts.join(", ")})` : ""}\n`,
    );
  for (const t of b.targets) process.stdout.write(`target ${t.ref} → ${t.kind}${t.path ? ` ${t.path}` : ""}\n`);
  return 0;
}

interface GlossaryEntry {
  word: string;
  text: string;
  see_also?: string;
}

/** `te glossary [word]` — one sentence per tool word the UI shows (TE-0367). */
export async function glossaryCmd(args: string[], home?: string): Promise<number> {
  const word = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--ws");
  const r = (await daemonApi("GET", `/api/glossary?${wsQ(args)}`, undefined, home)) as {
    packs: Record<string, GlossaryEntry[]>;
  };
  const packs = Object.keys(r.packs);
  const entries = packs
    .flatMap((pack) => r.packs[pack].map((e) => ({ pack, ...e })))
    .sort((a, b) => a.word.localeCompare(b.word));
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(entries, null, 2) + "\n");
    return 0;
  }
  const needle = word?.toLowerCase();
  const hits = needle ? entries.filter((e) => e.word.toLowerCase().includes(needle)) : entries;
  if (!hits.length) {
    process.stdout.write(word ? `no glossary entry for "${word}"\n` : "no glossary entries\n");
    return 0;
  }
  for (const e of hits) {
    const dup = packs.length > 1 ? ` (${e.pack})` : "";
    const also = e.see_also ? ` (see also: ${e.see_also})` : "";
    process.stdout.write(`${e.word}${dup} — ${e.text}${also}\n`);
  }
  return 0;
}

/** `te search <words…>` — deep search over finished work, decisions and lessons (GL-0354). */
export async function searchCmd(args: string[], home?: string): Promise<number> {
  const words = args.filter((a) => !a.startsWith("-"));
  if (!words.length) {
    process.stderr.write("usage: te search <words…> [--domain <d>] [--limit N] [--ws <name>]\n");
    return 2;
  }
  const q = [
    `text=${encodeURIComponent(words.join(" "))}`,
    wsQ(args),
    opt(args, "--domain") ? `domain=${encodeURIComponent(opt(args, "--domain")!)}` : "",
    opt(args, "--limit") ? `limit=${encodeURIComponent(opt(args, "--limit")!)}` : "",
  ]
    .filter(Boolean)
    .join("&");
  const hits = (await daemonApi("GET", `/api/search?${q}`, undefined, home)) as {
    kind: string;
    id: string;
    title: string;
    snippet: string;
  }[];
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(hits, null, 2) + "\n");
    return 0;
  }
  if (!hits.length) {
    process.stdout.write(`no hits for "${words.join(" ")}"\n`);
    return 0;
  }
  for (const h of hits) process.stdout.write(`${h.kind} ${h.id} "${h.title}" — ${h.snippet}\n`);
  return 0;
}

/** `te history <path>` — the finished items that changed it (GL-0353). */
export async function historyCmd(args: string[], home?: string): Promise<number> {
  let path = args.find((a) => !a.startsWith("-"));
  if (!path) {
    process.stderr.write("usage: te history <path> [--repo <name>] [--limit N] [--ws <name>]\n");
    return 2;
  }
  let repo = opt(args, "--repo");
  const i = path.indexOf(":");
  if (repo === undefined && i > 0) {
    repo = path.slice(0, i).trim();
    path = path.slice(i + 1).trim();
  }
  const q = [
    `path=${encodeURIComponent(path)}`,
    wsQ(args),
    repo ? `repo=${encodeURIComponent(repo)}` : "",
    opt(args, "--limit") ? `limit=${encodeURIComponent(opt(args, "--limit")!)}` : "",
  ]
    .filter(Boolean)
    .join("&");
  const rows = (await daemonApi("GET", `/api/history?${q}`, undefined, home)) as HistoryRow[];
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    return 0;
  }
  if (!rows.length) {
    process.stdout.write(`no history for ${path}\n`);
    return 0;
  }
  for (const r of rows) process.stdout.write(historyLine(r) + "\n");
  return 0;
}

/**
 * `te why <ID> [field|record]` (TE-0407) — who wrote a stored value, when
 * and on what basis; the same lines the agent `why` call prints.
 */
export async function whyCmd(args: string[], home?: string): Promise<number> {
  const ids = args.filter((a, i) => !a.startsWith("-") && args[i - 1] !== "--ws");
  if (!ids.length) {
    process.stderr.write("usage: te why <ID> [field|record] [--ws <name>]\n");
    return 2;
  }
  const q = [`id=${encodeURIComponent(ids[0])}`, wsQ(args), ids[1] ? `what=${encodeURIComponent(ids[1])}` : ""]
    .filter(Boolean)
    .join("&");
  const r = (await daemonApi("GET", `/api/why?${q}`, undefined, home)) as { lines: string[] };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    return 0;
  }
  for (const l of r.lines) process.stdout.write(l + "\n");
  return 0;
}

/** `te now [--minutes N] [--energy low]` — the human next-pick (TE-0628). */
export async function nowCmd(args: string[], home?: string): Promise<number> {
  const minutesArg = opt(args, "--minutes");
  const minutes = minutesArg === undefined ? undefined : Number(minutesArg);
  if (minutes !== undefined && (!Number.isInteger(minutes) || minutes <= 0)) {
    process.stderr.write("usage: --minutes <N> — a positive integer\n");
    return 2;
  }
  const energy = opt(args, "--energy");
  const q = [
    wsQ(args),
    minutes !== undefined ? `minutes=${minutes}` : "",
    energy ? `energy=${encodeURIComponent(energy)}` : "",
  ]
    .filter(Boolean)
    .join("&");
  const pick = (await daemonApi("GET", `/api/now${q ? `?${q}` : ""}`, undefined, home)) as {
    id?: string;
    title?: string;
    reason?: string;
  };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(pick, null, 2) + "\n");
    return 0;
  }
  if (!pick.id) {
    process.stdout.write("Nothing to do now.\n");
    return 0;
  }
  process.stdout.write(`${pick.id} "${pick.title}"\n${pick.reason}\n`);
  return 0;
}

export async function graphCmd(args: string[], home?: string): Promise<number> {
  const q = [
    wsQ(args),
    opt(args, "--root") ? `root=${opt(args, "--root")}` : "",
    opt(args, "--depth") ? `depth=${opt(args, "--depth")}` : "",
  ]
    .filter(Boolean)
    .join("&");
  const r = (await daemonApi("GET", `/api/graph${q ? `?${q}` : ""}`, undefined, home)) as {
    mermaid: string;
  };
  process.stdout.write(r.mermaid + "\n");
  return 0;
}

type ValidateFinding = { severity: string; item?: string; path?: string; message: string };

export async function validateCmd(args: string[], home?: string): Promise<number> {
  const findings = (await daemonApi(
    "GET",
    `/api/findings?${wsQ(args)}`,
    undefined,
    home,
  )) as ValidateFinding[];
  // TE-0669: with no --ws the report also carries the superglobal workspace's
  // findings under a `superglobal:` heading; `--ws <superglobal>` returns only those.
  let superName: string | undefined;
  let superFindings: ValidateFinding[] = [];
  if (!opt(args, "--ws")) {
    const wss = (await daemonApi("GET", "/api/workspaces", undefined, home)) as {
      superglobal?: { name: string };
    };
    if (wss.superglobal) {
      superName = wss.superglobal.name;
      superFindings = (await daemonApi(
        "GET",
        `/api/findings?ws=${encodeURIComponent(superName)}`,
        undefined,
        home,
      )) as ValidateFinding[];
    }
  }
  const hasError = [...findings, ...superFindings].some((f) => f.severity === "error");
  if (flag(args, "--json")) {
    process.stdout.write(
      JSON.stringify(
        superName ? { findings, superglobal: { name: superName, findings: superFindings } } : findings,
        null,
        2,
      ) + "\n",
    );
    return hasError ? 1 : 0;
  }
  const line = (f: ValidateFinding) => `${f.severity} ${f.item ?? f.path ?? ""} ${f.message}`;
  for (const f of findings) process.stdout.write(line(f) + "\n");
  if (!findings.length) process.stdout.write("no findings\n");
  if (superName) {
    process.stdout.write("superglobal:\n");
    if (!superFindings.length) process.stdout.write("  no findings\n");
    else for (const f of superFindings) process.stdout.write(`  ${line(f)}\n`);
  }
  return hasError ? 1 : 0;
}

interface MirrorReport {
  remote: string;
  done: string[];
  problems: string[];
  skipped?: string;
}

interface CodeReport {
  resource: string;
  skipped?: string;
  remote?: string;
  done: string[];
  problems: string[];
  /** GF2 graphify refresh lines — informational, never counted as trouble */
  graphify?: string[];
  mirrors?: MirrorReport[];
}

/**
 * `te sync [--leave] [-m msg]` — bring this machine level with the others:
 * plans pull/commit/push, then code (base + open te/* branches) pull/push.
 * `--leave` first hands this machine's in-progress tasks over (released,
 * work committed, branches kept). `--status` only reports.
 */
export async function syncCmd(args: string[], home?: string): Promise<number> {
  if (flag(args, "--status")) return syncStatusCmd(args, home);
  const message = opt(args, "-m") ?? opt(args, "--message") ?? "";
  const r = (await daemonApi(
    "POST",
    `/api/sync-all?${wsQ(args)}`,
    { leave: flag(args, "--leave"), message, remote: opt(args, "--remote"), dryRun: flag(args, "--dry-run") },
    home,
  )) as {
    released: string[];
    saved: string[];
    problems: string[];
    plans: {
      error?: string;
      remote?: string;
      pulled?: number;
      committed?: number;
      pushed?: boolean;
      dryRun?: boolean;
      behind?: number;
      ahead?: number;
      changes?: number;
      clashes?: string[];
      mirrors?: MirrorReport[];
    };
    // TE-0671: the superglobal workspace's plans repo syncs beside the
    // project's — same shapes, no claims and no code repos.
    superglobal?: {
      error?: string;
      remote?: string;
      pulled?: number;
      committed?: number;
      pushed?: boolean;
      dryRun?: boolean;
      behind?: number;
      ahead?: number;
      changes?: number;
      clashes?: string[];
      mirrors?: MirrorReport[];
    };
    code: CodeReport[];
  };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    return 0;
  }
  const w = (s: string) => process.stdout.write(s + "\n");
  let trouble = r.problems.length;
  if (r.released.length) w(`handed over: ${r.released.join(", ")} (released here, work kept on their branches)`);
  if (r.saved.length) w(`saved WIP: ${r.saved.join(", ")}`);
  for (const p of r.problems) w(`! ${p}`);
  if (r.plans.dryRun) {
    w(`plans: [dry run] ${r.plans.behind} to pull, ${r.plans.ahead} to push, ${r.plans.changes} uncommitted${r.plans.remote ? ` (${r.plans.remote})` : ""}`);
    for (const c of r.plans.clashes ?? []) {
      trouble++;
      w(`  ! ${c}`);
    }
  } else if (r.plans.error) {
    trouble++;
    w(`plans: ! ${r.plans.error}`);
  } else {
    const bits = [
      r.plans.pulled ? `pulled ${r.plans.pulled}` : "",
      r.plans.committed ? `committed ${r.plans.committed}` : "",
      r.plans.pushed ? "pushed" : "",
    ].filter(Boolean);
    w(`plans: ${bits.length ? bits.join(", ") : "up to date"}${r.plans.remote ? ` (${r.plans.remote})` : ""}`);
  }
  // one line per mirror: a not-mounted mirror is information, not a problem
  const mirrorLine = (m: MirrorReport) => {
    if (m.skipped) {
      w(`  mirror ${m.remote}: ${m.skipped}`);
      return;
    }
    w(`  mirror ${m.remote}: ${m.done.length ? m.done.join(", ") : "up to date"}${m.problems.length ? ` — ! ${m.problems.join("; ")}` : ""}`);
    trouble += m.problems.length;
  };
  // TE-0671: the superglobal plans repo — same report shape as `plans`.
  const superLine = (sg: NonNullable<typeof r.superglobal>) => {
    if (sg.error) {
      trouble++;
      w(`superglobal: ! ${sg.error}`);
      return;
    }
    if (sg.dryRun) {
      w(`superglobal: [dry run] ${sg.behind} to pull, ${sg.ahead} to push, ${sg.changes} uncommitted${sg.remote ? ` (${sg.remote})` : ""}`);
      for (const c of sg.clashes ?? []) {
        trouble++;
        w(`  ! ${c}`);
      }
    } else {
      const bits = [
        sg.pulled ? `pulled ${sg.pulled}` : "",
        sg.committed ? `committed ${sg.committed}` : "",
        sg.pushed ? "pushed" : "",
      ].filter(Boolean);
      w(`superglobal: ${bits.length ? bits.join(", ") : "up to date"}${sg.remote ? ` (${sg.remote})` : ""}`);
    }
    for (const m of sg.mirrors ?? []) mirrorLine(m);
  };
  if (r.superglobal) superLine(r.superglobal);
  for (const m of r.plans.mirrors ?? []) mirrorLine(m);
  const skipped = r.code.filter((c) => c.skipped && !(c.mirrors ?? []).length);
  for (const c of r.code) {
    const mirrors = c.mirrors ?? [];
    if (c.skipped && !mirrors.length) continue;
    if (c.skipped) {
      w(`code ${c.resource}: skipped (${c.skipped})`);
    } else {
      w(`code ${c.resource}: ${c.done.length ? c.done.join(", ") : "up to date"}${c.remote ? ` (${c.remote})` : ""}`);
      for (const p of c.problems) w(`  ! ${p}`);
      trouble += c.problems.length;
    }
    for (const g of c.graphify ?? []) w(`  ${g}`);
    for (const m of mirrors) mirrorLine(m);
  }
  if (skipped.length) w(`skipped: ${skipped.map((c) => `${c.resource} (${c.skipped})`).join(", ")}`);
  return trouble ? 1 : 0;
}

async function syncStatusCmd(args: string[], home?: string): Promise<number> {
  const s = (await daemonApi("GET", `/api/sync?${wsQ(args)}`, undefined, home)) as {
    repo: { remote: boolean; ahead: number; behind: number; upstream?: string };
    unsyncedClaims: string[];
    notPushed: Array<{ item: string; resource: string; merge_commit: string }>;
    pushed: Array<{ item: string; resource: string; remotes: string[] }>;
    superglobal?: { repo: { remote: boolean; ahead: number; behind: number; upstream?: string } };
  };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(s, null, 2) + "\n");
    return 0;
  }
  if (!s.repo.remote) {
    process.stdout.write("plans repo has no remote (sync is manual file/git ops)\n");
  } else {
    process.stdout.write(`plans repo: ${s.repo.ahead} ahead, ${s.repo.behind} behind ${s.repo.upstream ?? "?"}\n`);
  }
  // TE-0671: the superglobal workspace's plans repo, same status shape.
  if (s.superglobal) {
    const sg = s.superglobal.repo;
    process.stdout.write(
      sg.remote
        ? `superglobal repo: ${sg.ahead} ahead, ${sg.behind} behind ${sg.upstream ?? "?"}\n`
        : "superglobal repo has no remote\n",
    );
  }
  if (s.unsyncedClaims.length) process.stdout.write(`unsynced claims: ${s.unsyncedClaims.join(", ")}\n`);
  for (const d of s.notPushed) {
    process.stdout.write(`not pushed: ${d.item} ${d.resource} ${d.merge_commit.slice(0, 12)}\n`);
  }
  for (const d of s.pushed) {
    process.stdout.write(`pushed: ${d.item} ${d.resource} → ${d.remotes.join(", ")}\n`);
  }
  return 0;
}

export async function statusCmd(args: string[], home?: string): Promise<number> {
  // GL-0367: /health carries workspaces that failed to load — print the
  // real error instead of the bare "no workspace registered" that every
  // workspace-scoped route returns when nothing loaded.
  let loadErrors: Record<string, string> = {};
  try {
    const h = (await daemonApi("GET", "/health", undefined, home)) as {
      load_errors?: Record<string, string>;
    };
    loadErrors = h.load_errors ?? {};
  } catch {
    // no health data — inbox error below reports the real state
  }
  let inbox: unknown;
  try {
    inbox = await daemonApi("GET", `/api/inbox?${wsQ(args)}`, undefined, home);
  } catch (e) {
    if (Object.keys(loadErrors).length && /no workspace registered/.test((e as Error).message)) {
      if (flag(args, "--json")) {
        process.stdout.write(JSON.stringify({ load_errors: loadErrors }, null, 2) + "\n");
      } else {
        for (const [name, msg] of Object.entries(loadErrors))
          process.stderr.write(`workspace '${name}' failed to load: ${msg}\n`);
      }
      return 1;
    }
    throw e;
  }
  const i = inbox as {
    drafts: string[];
    questions: Array<{ id: string; question?: { text: string } }>;
    reviews: string[];
    attention?: Array<{ id: string; flag: string; field: string; date: string }>;
    accept_waiting?: Array<{ id: string; deps: string[] }>;
    claims: Array<{ item: string }>;
    drop_flags: Array<{ id: string; by: string }>;
    finding_counts?: { total?: number };
    /** TE-0707: roles the dispatcher marked down — one line per role */
    dispatch_downs?: Array<{ role: string; cause: string; since: string; next_retry_at: string }>;
    /** TE-0873: grouped reviewer conflicts — one selection answers each entry */
    reviewer_conflicts?: Array<{ id: string; cause: string; coder_model?: string; item_ids: string[] }>;
    load_errors?: Record<string, string>;
  };
  const allErrors = { ...loadErrors, ...(i.load_errors ?? {}) };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify({ ...i, load_errors: allErrors }, null, 2) + "\n");
    return 0;
  }
  for (const [name, msg] of Object.entries(allErrors))
    process.stderr.write(`workspace '${name}' failed to load: ${msg}\n`);
  process.stdout.write(
    [
      `drafts: ${i.drafts.join(", ") || "-"}`,
      `questions: ${i.questions.map((q) => q.id).join(", ") || "-"}`,
      `reviews: ${i.reviews.join(", ") || "-"}`,
      `attention: ${(i.attention ?? []).length}`,
      `accept waits: ${(i.accept_waiting ?? []).map((x) => `${x.id} (needs ${x.deps.join(", ")})`).join(", ") || "-"}`,
      `drop flags: ${(i.drop_flags ?? []).map((f) => `${f.id} (${f.by})`).join(", ") || "-"}`,
      `conflicted claims: ${i.claims.map((c) => c.item).join(", ") || "-"}`,
      `findings: ${i.finding_counts?.total ?? 0}`,
    ].join("\n") + "\n",
  );
  // TE-0707: one inbox line per down role — cause, down-since, next retry
  for (const down of i.dispatch_downs ?? []) {
    process.stdout.write(
      `Cannot start ${down.role} agents: ${down.cause}` +
        ` — since ${down.since.slice(0, 16).replace("T", " ")},` +
        ` next retry ${down.next_retry_at.slice(0, 16).replace("T", " ")}\n`,
    );
  }
  // TE-0873: reviewer selections are inbox entries too — the status output
  // names the items and the command that answers the group
  for (const conflict of i.reviewer_conflicts ?? []) {
    process.stdout.write(
      `select reviewer for ${conflict.item_ids.join(", ")}` +
        ` — coder model ${conflict.coder_model ?? "undeclared"}` +
        ` — te dispatch reviewer-select ${conflict.id} <choice>\n`,
    );
  }
  const h = (await daemonApi("GET", `/api/handoff?${wsQ(args)}`, undefined, home)) as {
    lines: string[];
    foreign?: Array<{
      item: string;
      holder: string;
      machine: string;
      claimed_at: string;
      conflicted?: boolean;
    }>;
  };
  for (const l of h.lines) process.stdout.write(`${l}\n`);
  // TE-0346: --held expands the per-machine count lines into one line per claim
  if (flag(args, "--held")) {
    for (const l of heldDetailLines(h.foreign ?? [])) process.stdout.write(`${l}\n`);
  }
  // TEO-0032: one line per workspace whose kit source is a local folder
  // carrying a newer kit_version — a disk read only, never a network call
  const wanted = opt(args, "--ws")?.toLowerCase();
  for (const [name, entry] of Object.entries(loadRegistry(home).workspaces)) {
    if (wanted && name.toLowerCase() !== wanted) continue;
    const line = kitBehindLine(entry.root, name);
    if (line) process.stdout.write(`${line}\n`);
  }
  return 0;
}
