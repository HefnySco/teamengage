import { daemonApi } from "../client.js";
import { DONE_STATUS } from "../pack.js";

/**
 * `te metrics` — derived scorecards from the event log (GL-0317): agent
 * table, tier and domain roll-ups, or one plan's parts with --plan.
 */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `ws=${encodeURIComponent(w)}` : "";
};

function fmtMs(ms?: number): string {
  if (ms === undefined) return "-";
  const m = ms / 60000;
  if (m < 60) return `${Math.round(m)}m`;
  const h = m / 60;
  if (h < 24) return `${h < 10 ? h.toFixed(1) : Math.round(h)}h`;
  return `${(h / 24).toFixed(1)}d`;
}
const pct = (x?: number) => (x === undefined ? "-" : `${Math.round(x * 100)}%`);

interface Rollup {
  items: number;
  done: number;
  claims: number;
  review_rounds: number;
  bounces: number;
  handoffs: number;
  rejects: number;
  bounce_rate?: number;
  median_claim_to_submit_ms?: number;
  median_submit_to_accept_ms?: number;
  median_claim_to_accept_ms?: number;
  tokens_in: number;
  tokens_out: number;
  usd: number;
}
interface Group extends Rollup {
  key: string;
}
interface Part {
  id: string;
  title: string;
  status: string;
  tier: string;
  domains: string[];
  metrics: {
    review_rounds: number;
    bounces: number;
    handoffs: number;
    done: number;
    worker?: string;
    claim_to_submit_ms: number[];
    submit_to_accept_ms: number[];
    tokens_in: number;
    tokens_out: number;
    usd: number;
  } | null;
  protocol?: {
    calls: number;
    chars: number;
    tokens: number;
    sessions: string[];
    tools: Record<string, { calls: number; chars_in: number; chars_out: number }>;
  } | null;
}
interface ProtocolRow {
  key: string;
  items: { id: string; calls: number }[];
  calls: number;
  chars: number;
  tokens: number;
  top_tools: { tool: string; calls: number; chars: number }[];
}
interface ProtocolSection {
  totals: Omit<ProtocolRow, "key">;
  roles: ProtocolRow[];
  kinds: ProtocolRow[];
  items: Record<
    string,
    {
      calls: number;
      chars: number;
      tokens: number;
      sessions: string[];
      tools: Record<string, { calls: number; chars_in: number; chars_out: number }>;
    }
  >;
}
interface MetricsResponse {
  totals: Rollup;
  lessons_after_hard?: { hard_submits: number; lessons_left: number };
  lessons?: { harvested: number; accepted: number; dropped: number };
  /** TE-0429: one row per live lesson — shown count, last shown, the
   *  bounce rate of the items the showing briefs were for */
  lesson_use?: {
    ref: string;
    shown: number;
    last_shown?: string;
    items: number;
    bounce_rate?: number;
  }[];
  agents?: Group[];
  tiers?: Group[];
  models?: Group[];
  reviewers?: { model: string; ok: number; issues: number; wrong_ok: number }[];
  advice?: {
    action: string;
    item_type: string;
    tier: string;
    project: string;
    risk: string;
    followed: number;
    overridden: number;
    run: number;
  }[];
  domains?: Group[];
  protocol?: ProtocolSection;
  /** TE-0436: done-item brief chars before/after the digest memory (item-owned estimate). */
  done_brief_chars?: {
    done_items: number;
    with_digest: number;
    before_chars: number;
    after_chars: number;
    saved_chars: number;
    items: {
      id: string;
      title: string;
      digest: boolean;
      before_chars: number;
      after_chars: number;
      saved_chars: number;
    }[];
  };
  plan?: string;
  parts?: Part[];
}

function table(head: string[], rows: string[][]) {
  const w = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const fmt = (r: string[]) =>
    r
      .map((v, c) => v.padEnd(w[c]))
      .join("  ")
      .trimEnd();
  process.stdout.write(fmt(head) + "\n");
  for (const r of rows) process.stdout.write(fmt(r) + "\n");
}

const tok = (n?: number) => {
  if (!n) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
};
const usd = (n?: number) => (!n ? "-" : `$${n < 1 ? n.toFixed(4).replace(/0+$/, "") : n.toFixed(2)}`);

const hasCost = (gs: { tokens_in?: number; tokens_out?: number; usd?: number }[]) =>
  gs.some((g) => (g.tokens_in ?? 0) + (g.tokens_out ?? 0) + (g.usd ?? 0) > 0);

// cost columns appear only when some row actually reported cost (GL-0318)
const groupTable = (label: string, gs: Group[]) => {
  const cost = hasCost(gs);
  const head = [label, "items", DONE_STATUS, "claim→accept", "bounce%"];
  if (cost) head.push("tok in/out", "usd");
  const rows = gs.map((g) => {
    const r = [
      g.key,
      String(g.items),
      String(g.done),
      fmtMs(g.median_claim_to_accept_ms),
      pct(g.bounce_rate),
    ];
    if (cost) r.push(`${tok(g.tokens_in)}/${tok(g.tokens_out)}`, usd(g.usd));
    return r;
  });
  table(head, rows);
};

export async function metricsCmd(args: string[], home?: string): Promise<number> {
  const plan = opt(args, "--plan");
  const protocolId = opt(args, "--protocol");
  const q = [wsQ(args), plan ? `plan=${encodeURIComponent(plan.toUpperCase())}` : ""]
    .filter(Boolean)
    .join("&");
  const data = (await daemonApi(
    "GET",
    `/api/metrics${q ? `?${q}` : ""}`,
    undefined,
    home,
  )) as MetricsResponse;
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    return 0;
  }

  // TE-0358: --protocol <ID> — one item's protocol bill, per tool
  if (protocolId) {
    const id = protocolId.toUpperCase();
    const p = data.protocol?.items?.[id];
    if (!p) {
      process.stdout.write(`${id}: no protocol counts recorded\n`);
      return 1;
    }
    process.stdout.write(
      `${id}: ${p.calls} calls, ${p.chars} chars, ~${p.tokens} protocol tokens\n`,
    );
    if (p.sessions.length)
      process.stdout.write(`sessions: ${p.sessions.join(", ")}\n`);
    const rows = Object.entries(p.tools)
      .map(([tool, u]) => ({ tool, ...u }))
      .sort(
        (a, b) =>
          b.chars_in + b.chars_out - (a.chars_in + a.chars_out) ||
          a.tool.localeCompare(b.tool),
      );
    table(
      ["tool", "calls", "chars in", "chars out"],
      rows.map((r) => [r.tool, String(r.calls), String(r.chars_in), String(r.chars_out)]),
    );
    return 0;
  }

  if (data.plan) {
    const t = data.totals;
    process.stdout.write(
      `${data.plan}: ${t.items} items, ${t.done} done, ${t.review_rounds} review rounds, ` +
        `${t.bounces} bounces, ${t.handoffs} handoffs — med claim→submit ${fmtMs(t.median_claim_to_submit_ms)}, ` +
        `submit→accept ${fmtMs(t.median_submit_to_accept_ms)}\n\n`,
    );
    const parts = data.parts ?? [];
    const cost = parts.some(
      (p) => (p.metrics?.tokens_in ?? 0) + (p.metrics?.tokens_out ?? 0) > 0,
    );
    const proto = parts.some((p) => (p.protocol?.calls ?? 0) > 0);
    const head = ["part", "status", "title", "rounds", "bounces", "worker"];
    if (cost) head.push("tok in/out");
    if (proto) head.push("calls", "proto tok");
    const rows = parts.map((p) => {
      const r = [
        p.id,
        p.status,
        p.title,
        String(p.metrics?.review_rounds ?? 0),
        String(p.metrics?.bounces ?? 0),
        p.metrics?.worker ?? "-",
      ];
      if (cost) r.push(`${tok(p.metrics?.tokens_in)}/${tok(p.metrics?.tokens_out)}`);
      if (proto) r.push(String(p.protocol?.calls ?? 0), `~${tok(p.protocol?.tokens)}`);
      return r;
    });
    table(head, rows);
    return 0;
  }

  const t = data.totals;
  process.stdout.write(
    `${t.items} items with events — ${t.done} done, ${t.review_rounds} review rounds, ` +
      `${t.bounces} bounces, ${t.handoffs} handoffs\n`,
  );
  if (data.lessons_after_hard) {
    // TE-0198: submits after a failed attempt that left a lesson behind
    process.stdout.write(
      `lessons after hard tasks: ${data.lessons_after_hard.lessons_left} of ${data.lessons_after_hard.hard_submits}\n`,
    );
  }
  if (data.lessons) {
    // TE-0404: the harvest pipeline — candidates recorded, human's calls
    process.stdout.write(
      `lesson candidates: ${data.lessons.harvested} harvested, ${data.lessons.accepted} accepted, ${data.lessons.dropped} dropped\n`,
    );
  }
  if (data.done_brief_chars) {
    const d = data.done_brief_chars;
    process.stdout.write(
      `done brief chars: ${tok(d.before_chars)} before digest → ${tok(d.after_chars)} after ` +
        `(${tok(d.saved_chars)} saved; ${d.with_digest}/${d.done_items} done items have a digest)\n`,
    );
  }
  process.stdout.write("\n");
  // TE-0429: per-lesson use — shown count, last shown, bounce rate of the
  // items the showing briefs were for (unused lessons sort first)
  const lessonUse = data.lesson_use ?? [];
  if (lessonUse.length) {
    process.stdout.write("lessons\n");
    table(
      ["lesson", "shown", "last shown", "items", "bounce%"],
      lessonUse.map((r) => [
        r.ref,
        String(r.shown),
        r.last_shown ?? "-",
        String(r.items),
        pct(r.bounce_rate),
      ]),
    );
    process.stdout.write("\n");
  }
  const agents = data.agents ?? [];
  if (agents.length) {
    process.stdout.write("agents\n");
    groupTable("agent", agents);
    process.stdout.write("\n");
  }
  const tiers = data.tiers ?? [];
  if (tiers.length) {
    process.stdout.write("tiers\n");
    groupTable("tier", tiers);
    process.stdout.write("\n");
  }
  const models = data.models ?? [];
  if (models.length) {
    process.stdout.write("models\n");
    groupTable("model", models);
    process.stdout.write("\n");
  }
  const reviewers = data.reviewers ?? [];
  if (reviewers.length) {
    process.stdout.write("reviewers\n");
    table(
      ["model", "ok", "issues", "wrong ok"],
      reviewers.map((r) => [r.model, String(r.ok), String(r.issues), String(r.wrong_ok)]),
    );
    process.stdout.write("\n");
  }
  // TE-0368: the human's follow record per advice type — the same rows
  // GET /api/advice/trust serves (run = followed outcomes in a row now)
  const advice = data.advice ?? [];
  if (advice.length) {
    process.stdout.write("advice\n");
    table(
      ["action", "type", "tier", "project", "risk", "followed", "overridden", "run"],
      advice.map((r) => [
        r.action,
        r.item_type || "-",
        r.tier || "-",
        r.project || "-",
        r.risk || "-",
        String(r.followed),
        String(r.overridden),
        String(r.run),
      ]),
    );
    process.stdout.write("\n");
  }
  const domains = (data.domains ?? []).filter((g) => g.items > 0);
  if (domains.length) {
    process.stdout.write("domains\n");
    groupTable("domain", domains);
    process.stdout.write("\n");
  }
  // TE-0358: the protocol's own bill — per role and per agent kind
  const protocol = data.protocol;
  const protoTable = (label: string, rows: ProtocolRow[]) => {
    table(
      [label, "calls", "chars", "~tokens", "calls/item", "top tools"],
      rows.map((r) => [
        r.key,
        String(r.calls),
        tok(r.chars),
        `~${tok(r.tokens)}`,
        r.items.map((i) => `${i.id}:${i.calls}`).join(", "),
        r.top_tools.map((t) => `${t.tool}:${tok(t.chars)}`).join(", "),
      ]),
    );
  };
  if (protocol && protocol.totals.calls > 0) {
    process.stdout.write(
      `protocol: ${protocol.totals.calls} calls, ${tok(protocol.totals.chars)} chars, ~${tok(protocol.totals.tokens)} tokens\n`,
    );
    if (protocol.roles.length) {
      process.stdout.write("by role\n");
      protoTable("role", protocol.roles);
      process.stdout.write("\n");
    }
    if (protocol.kinds.length) {
      process.stdout.write("by agent kind\n");
      protoTable("kind", protocol.kinds);
      process.stdout.write("\n");
    }
    process.stdout.write("per item — te metrics --protocol <ID>\n");
  }
  return 0;
}
