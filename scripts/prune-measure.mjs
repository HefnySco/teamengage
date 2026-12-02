#!/usr/bin/env node
/**
 * scripts/prune-measure.mjs — measure what makes done-item records and briefs large (TE-0433).
 *
 * Record mode scans <plans>/items and selects done implementation items
 * (task, bug, spike) by size: the sorted list is sampled at evenly spaced
 * indexes, so the table holds small, median and very large records in one
 * deterministic run.
 *
 * Brief mode also asks a running daemon for each item's full brief. It does
 * not register a session: pass the current session token with --session or
 * TE_SESSION. The brief split is a read of the rendered text: meta lines,
 * the contiguous submission block (`evidence:`, `for the human:`,
 * `walkthrough:`, `latest review:`), the rendered source task file, then the
 * dependency/reference/ranked-context blocks. The four parts partition the
 * reply exactly for the measured corpus.
 *
 *   node scripts/prune-measure.mjs --plans ~/de_code/Tasks/.teamengage \
 *     --url http://127.0.0.1:4747 --session "$TE_SESSION"
 *
 * Options: --sample <n> (default 30), --json, --out <file>.
 */

import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

function parseArgs(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  return {
    plans: opt("--plans") ?? process.env.TE_PLANS,
    sample: Number(opt("--sample") ?? "30"),
    url: opt("--url") ?? process.env.TE_URL,
    session: opt("--session") ?? process.env.TE_SESSION,
    out: opt("--out"),
    json: argv.includes("--json"),
  };
}

function frontmatterOf(text) {
  if (!text.startsWith("---\n")) return { text: "", body: text };
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return { text: "", body: text };
  return { text: text.slice(0, end + 5), body: text.slice(end + 5) };
}

function scalar(meta, key) {
  const m = new RegExp(`^${key}:\\s*([^\\n]+)`, "m").exec(meta);
  return m?.[1]?.trim() ?? "";
}

/** One top-level YAML key's block inside the frontmatter, including the key line. */
function yamlBlock(meta, key) {
  const m = new RegExp(`^${key}:\\s*(?:\\n|$)`, "m").exec(meta);
  if (!m) return "";
  const rest = meta.slice(m.index + m[0].length);
  const next = /^[A-Za-z_][\w-]*:/m.exec(rest);
  const end = next ? m.index + m[0].length + next.index : meta.length;
  return meta.slice(m.index, end);
}

/** Top-level `## ` sections of the item record. `###` walkthrough entries stay inside their section. */
function sectionsOf(body) {
  const matches = [...body.matchAll(/^##\s+(.+?)\s*$/gm)];
  const out = new Map();
  for (const [i, m] of matches.entries()) {
    const end = i + 1 < matches.length ? matches[i + 1].index : body.length;
    out.set(m[1].trim().toLowerCase(), body.slice(m.index, end));
  }
  return { sections: out, before: matches.length ? body.slice(0, matches[0].index) : body };
}

const TE_REC_TRAILER = /\s*<!--\s*te:rec\s+\S+\s+\S+\s+\S+\s+\S+\s*-->\s*$/;

/** The exact fallback row text `te history` derives for old items. */
function historyWhatOf(forHuman, walkthrough) {
  const clean = (text) => text.split("\n").map((line) => line.replace(TE_REC_TRAILER, ""));
  const whatLine = clean(forHuman)
    .map((line) => /^- what:\s*(.+)$/.exec(line)?.[1])
    .filter(Boolean)
    .at(-1);
  if (whatLine) return whatLine.trim().length;
  const first = clean(walkthrough)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#"));
  if (!first) return 0;
  const sentence = /^(.{3,240}?[.!?])(?=\s|$)/.exec(first);
  return (sentence ? sentence[1] : first.slice(0, 240)).length;
}

function itemFiles(plansDir) {
  const itemsDir = join(plansDir, "items");
  const out = [];
  for (const prefix of readdirSync(itemsDir, { withFileTypes: true })) {
    if (!prefix.isDirectory()) continue;
    for (const file of readdirSync(join(itemsDir, prefix.name))) {
      if (file.endsWith(".md")) out.push(join(itemsDir, prefix.name, file));
    }
  }
  return out.sort();
}

function measureItem(path, plansDir) {
  const text = readFileSync(path, "utf8");
  const fm = frontmatterOf(text);
  const meta = fm.text.replace(/^---\n/, "").replace(/\n---\n$/, "");
  const { sections, before } = sectionsOf(fm.body);
  const section = (name) => sections.get(name) ?? "";
  const log = section("log");
  const routineLogLines = log
    .split("\n")
    .filter(
      (line) =>
        /^- \S+ human edited the file(?: |$)/.test(line) ||
        /^- \S+ human (?:un)?starred\b/.test(line) ||
        /^- \S+ \S+ (?:un)?archived\b/.test(line),
    );
  const verifyPath = join(plansDir, "verify", `${scalar(meta, "id")}.yaml`);
  const historyWhat = historyWhatOf(section("for the human"), section("walkthrough"));
  return {
    id: scalar(meta, "id"),
    type: scalar(meta, "type"),
    status: scalar(meta, "status"),
    path,
    total: text.length,
    frontmatter: fm.text.length,
    ai_review: yamlBlock(meta, "ai_review").length,
    findings: yamlBlock(meta, "findings").length,
    log: log.length,
    log_routine: routineLogLines.reduce((sum, line) => sum + line.length + 1, 0),
    evidence: section("evidence").length,
    for_human: section("for the human").length,
    walkthrough: section("walkthrough").length,
    review: section("review").length,
    history_what: historyWhat,
    handoff: section("handoff").length,
    other: before.length,
    verify: existsSync(verifyPath) ? readFileSync(verifyPath, "utf8").length : 0,
  };
}

function selectSample(rows, n) {
  const sorted = [...rows].sort((a, b) => a.total - b.total || a.id.localeCompare(b.id));
  if (sorted.length <= n) return sorted;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < n; i++) {
    const at = Math.round((i * (sorted.length - 1)) / (n - 1));
    if (seen.has(at)) continue;
    seen.add(at);
    picked.push(sorted[at]);
  }
  return picked;
}

function linesWithEndings(text) {
  const out = [];
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf("\n", at);
    if (nl < 0) {
      out.push(text.slice(at));
      break;
    }
    out.push(text.slice(at, nl + 1));
    at = nl + 1;
  }
  return out;
}

const BLOCK_START =
  /^(dep |acceptance:|checks \(|warn:|relates |found by |review question |referenced by |target |touches |lessons \(|decision |domain decision |\s+\(.*domain_decisions|similar done items|open bugs on these paths|\s+\(\d+ history|context [\w.-]+:|rejected options|\s+\(folded:)/;
const SUBMISSION_LABELS = ["evidence:", "for the human:", "walkthrough:", "latest review:"];
const POST_SUBMISSION_META =
  /^(plan:|children:|idea:|discussion:|transcript:|tier: |authored by |handoff notes:|domains: |plan goal: |plan summary:|plan architecture:|plan decision |summary:|source:)/;

function analyzeBrief(text) {
  const lines = linesWithEndings(text);
  const pos = {};
  for (const [i, line] of lines.entries()) {
    const bare = line.replace(/\r?\n$/, "");
    if (SUBMISSION_LABELS.includes(bare) && !(bare in pos)) pos[bare] = i;
    if (bare.startsWith("source:") && !("source" in pos)) pos.source = i;
    if ("source" in pos && i > pos.source && !("context_start" in pos) && BLOCK_START.test(bare)) {
      pos.context_start = i;
    }
  }
  const sourceAt = pos.source ?? lines.length;
  const contextAt = pos.context_start ?? lines.length;
  const span = (a, b) => lines.slice(a, b).reduce((sum, line) => sum + line.length, 0);
  const out = {
    brief: text.length,
    preamble: span(0, sourceAt),
    source: span(sourceAt, contextAt),
    context: span(contextAt, lines.length),
    submission: 0,
    review_meta: 0,
    decisions: 0,
    lessons: 0,
    similar_history_bugs: 0,
    repo_context: 0,
    warnings_touches: 0,
    deps_refs: 0,
  };
  const ordered = SUBMISSION_LABELS.filter((label) => label in pos).sort((a, b) => pos[a] - pos[b]);
  const firstSubmission = ordered.length ? pos[ordered[0]] : sourceAt;
  let submissionEnd = sourceAt;
  if (ordered.length) {
    for (let i = firstSubmission + 1; i < sourceAt; i++) {
      const bare = lines[i].replace(/\r?\n$/, "");
      if (POST_SUBMISSION_META.test(bare)) {
        submissionEnd = i;
        break;
      }
    }
    out.submission = span(firstSubmission, submissionEnd);
  }
  out.review_meta = span(0, firstSubmission) + span(submissionEnd, sourceAt);
  let current = "deps_refs";
  for (const line of lines.slice(contextAt)) {
    const bare = line.replace(/\r?\n$/, "");
    if (bare.startsWith("warn:") || bare.startsWith("touches ")) current = "warnings_touches";
    else if (bare.startsWith("lessons (")) current = "lessons";
    else if (
      bare.startsWith("decision ") ||
      bare.startsWith("domain decision ") ||
      /^\s+\(.*domain_decisions/.test(bare) ||
      (current === "decisions" && /^\s+… \(.*more — brief .*more=decisions\)/.test(bare))
    )
      current = "decisions";
    else if (
      bare.startsWith("similar done items") ||
      bare.startsWith("open bugs on these paths") ||
      /^\s+\(\d+ history/.test(bare)
    )
      current = "similar_history_bugs";
    else if (bare.startsWith("context ")) current = "repo_context";
    else if (
      /^(dep |\s+provides:|relates |found by |review question |referenced by |target |rejected options)/.test(
        bare,
      )
    )
      current = "deps_refs";
    out[current] += line.length;
  }
  return out;
}

async function measureBriefs(rows, url, session) {
  if (!url || !session) return rows;
  const base = url.replace(/\/+$/, "");
  const fetchBrief = globalThis.fetch;
  const out = [];
  for (const row of rows) {
    const response = await fetchBrief(
      `${base}/agent/brief/${encodeURIComponent(row.id)}?full=true`,
      {
        headers: { "X-TE-Session": session },
      },
    );
    const text = await response.text();
    if (!response.ok) {
      out.push({ ...row, brief_error: text.trim() });
      continue;
    }
    out.push({ ...row, ...analyzeBrief(text) });
  }
  return out;
}

const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
const mean = (rows, key) => Math.round(sum(rows, key) / Math.max(1, rows.length));
const median = (rows, key) => {
  const xs = rows.map((row) => row[key] ?? 0).sort((a, b) => a - b);
  return xs.length ? xs[Math.floor(xs.length / 2)] : 0;
};
const max = (rows, key) => Math.max(0, ...rows.map((row) => row[key] ?? 0));
const fmt = (n) => (n === undefined ? "—" : n.toLocaleString("en-US"));

function markdownReport(rows, corpus) {
  const lines = [];
  lines.push(`Corpus: ${corpus.length} done implementation items (task, bug, spike).`);
  lines.push(`Sample: ${rows.length} items, evenly spaced through the size-sorted corpus.`);
  lines.push("");
  const verifyRows = corpus.filter((row) => row.verify > 0);
  lines.push(`Verify side files: ${verifyRows.length} files, ${fmt(sum(corpus, "verify"))} chars.`);
  lines.push(
    `History fallback text: mean ${fmt(mean(corpus, "history_what"))} chars, median ${fmt(median(corpus, "history_what"))}, max ${fmt(max(corpus, "history_what"))}.`,
  );
  lines.push("");
  lines.push("Corpus-wide item record totals (chars):");
  lines.push("");
  lines.push("| measure | sum | mean | median | max | share of records |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  const corpusTotal = Math.max(1, sum(corpus, "total"));
  for (const [label, key] of [
    ["item record", "total"],
    ["front-matter", "frontmatter"],
    ["ai_review inside front-matter", "ai_review"],
    ["review findings inside front-matter", "findings"],
    ["Log", "log"],
    ["routine Log lines", "log_routine"],
    ["Evidence", "evidence"],
    ["For the human", "for_human"],
    ["Walkthrough", "walkthrough"],
    ["Review", "review"],
  ]) {
    const total = sum(corpus, key);
    lines.push(
      `| ${label} | ${fmt(total)} | ${fmt(mean(corpus, key))} | ${fmt(median(corpus, key))} | ${fmt(max(corpus, key))} | ${((total / corpusTotal) * 100).toFixed(1)}% |`,
    );
  }
  lines.push("");
  lines.push(
    "| item | record | front-matter | ai_review | Log | Evidence | For the human | Walkthrough | Review | verify | brief | brief meta | brief source | brief context | brief submission |",
  );
  lines.push(
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of rows) {
    lines.push(
      `| ${row.id} | ${fmt(row.total)} | ${fmt(row.frontmatter)} | ${fmt(row.ai_review)} | ${fmt(row.log)} | ${fmt(row.evidence)} | ${fmt(row.for_human)} | ${fmt(row.walkthrough)} | ${fmt(row.review)} | ${fmt(row.verify)} | ${fmt(row.brief)} | ${fmt(row.review_meta)} | ${fmt(row.source)} | ${fmt(row.context)} | ${fmt(row.submission)} |`,
    );
  }
  lines.push("");
  lines.push("Aggregate over the sample (chars):");
  lines.push("");
  lines.push("| measure | sum | mean | median | max |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const [label, key] of [
    ["item record", "total"],
    ["front-matter", "frontmatter"],
    ["ai_review inside front-matter", "ai_review"],
    ["Log", "log"],
    ["Evidence", "evidence"],
    ["For the human", "for_human"],
    ["Walkthrough", "walkthrough"],
    ["Review", "review"],
    ["verify file", "verify"],
    ["brief", "brief"],
    ["brief meta", "review_meta"],
    ["brief source", "source"],
    ["brief context", "context"],
    ["brief submission", "submission"],
  ]) {
    lines.push(
      `| ${label} | ${fmt(sum(rows, key))} | ${fmt(mean(rows, key))} | ${fmt(median(rows, key))} | ${fmt(max(rows, key))} |`,
    );
  }
  lines.push("");
  lines.push("Brief context detail over the sample (chars):");
  lines.push("");
  lines.push("| part | sum | mean | max |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const [label, key] of [
    ["decisions", "decisions"],
    ["deps + refs", "deps_refs"],
    ["warnings + touches", "warnings_touches"],
    ["similar + history + open bugs", "similar_history_bugs"],
    ["lessons", "lessons"],
    ["repo context", "repo_context"],
  ]) {
    lines.push(
      `| ${label} | ${fmt(sum(rows, key))} | ${fmt(mean(rows, key))} | ${fmt(max(rows, key))} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.plans) throw new Error("pass --plans <path-to-.teamengage> (or TE_PLANS)");
  const plansDir = resolve(opts.plans);
  const corpus = itemFiles(plansDir)
    .map((path) => measureItem(path, plansDir))
    .filter((row) => row.status === "done" && ["task", "bug", "spike"].includes(row.type));
  let rows = selectSample(corpus, opts.sample);
  rows = await measureBriefs(rows, opts.url, opts.session);
  const report = opts.json
    ? `${JSON.stringify({ corpus_count: corpus.length, sample: rows }, null, 2)}\n`
    : markdownReport(rows, corpus);
  if (opts.out) writeFileSync(opts.out, report);
  else process.stdout.write(report);
}

main().catch((error) => {
  process.stderr.write(`prune-measure: ${error.message ?? error}\n`);
  process.exit(1);
});
