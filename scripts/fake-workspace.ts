#!/usr/bin/env node
/**
 * scripts/fake-workspace.ts — deterministic fake overlay workspace generator
 * (TeamEngage-OS phase A2). The e2e harness (A4) and the test deployment
 * (A5) build their workspaces with it.
 *
 *   npm run fake-workspace -- --out <dir> --seed <n> --size small|large
 *
 * Writes a complete overlay task folder: the `.teamengage/` tracking state
 * (items, claims, decisions, lessons, one ops job) plus the task files it
 * points at, in two projects. Every byte is derived from --seed — two runs
 * with the same seed produce byte-identical trees. All text is invented
 * here; nothing is copied from a real workspace.
 *
 * Self-contained on purpose: it must run under `node
 * --experimental-strip-types` (npm script), where src/*.ts imports with
 * `.js` specifiers do not resolve — so the small format helpers are
 * re-implemented here instead of imported from src/.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";

// ---------- deterministic PRNG (mulberry32) ----------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, arr: readonly T[]): T =>
  arr[Math.floor(r() * arr.length) % arr.length];

// ---------- invented vocabulary — never text from a real workspace ----------

const VERBS = [
  "Stabilize",
  "Align",
  "Route",
  "Compact",
  "Cache",
  "Mirror",
  "Throttle",
  "Index",
  "Retry",
  "Balance",
  "Seal",
  "Probe",
] as const;
const NOUNS = [
  "flux relay",
  "quanta buffer",
  "halo index",
  "lattice cache",
  "drift window",
  "ember queue",
  "nerve probe",
  "vault ledger",
  "cinder gate",
  "plasma wheel",
] as const;
const DETAILS = [
  "on cold start",
  "at the fold boundary",
  "during sync",
  "under load",
  "after a retry",
  "on the second pass",
  "when the clock slips",
  "across the split horizon",
] as const;
const DOMAIN_POOL = ["flux", "quanta", "halo", "lattice", "drift", "ember"] as const;
type Tier = "light" | "standard" | "heavy";

// ---------- small format helpers (mirrors of src/core/files conventions) ----------

/** `Mission re-run: reset seq!` → `mission-re-run-reset-seq` (≤ 48 chars). */
function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (s.length <= 48) return s || "task";
  const cut = s.slice(0, 48);
  if (s[48] === "-") return cut;
  return cut.replace(/-[^-]*$/, "") || cut;
}

/** Item-file key order — mirrors META_KEY_ORDER in src/core/files/markdown.ts. */
const META_KEY_ORDER = [
  "id",
  "type",
  "title",
  "status",
  "project",
  "domains",
  "targets",
  "depends_on",
  "parent",
  "feature",
  "relates",
  "found_by",
  "priority",
  "version",
  "created",
  "updated",
  "legacy_id",
  "imported_from",
  "source",
  "simple_source",
  "unblocks_on",
  "archived",
  "archived_at",
  "finished_at",
  "tier",
  "attempts",
  "authored_tier",
  "submitted_model",
  "star_color",
  "starred_at",
  "question",
  "ai_review",
  "findings",
];

function orderedMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const put = (k: string) => {
    const v = meta[k];
    if (v === undefined) return;
    if (Array.isArray(v) && v.length === 0) return;
    out[k] = v;
  };
  for (const k of META_KEY_ORDER) if (k in meta) put(k);
  for (const k of Object.keys(meta)) if (!(k in out)) put(k);
  return out;
}

/** Canonical frontmatter: `---\n<yaml with flow arrays>---\n` (emitFrontmatter). */
function frontmatter(meta: Record<string, unknown>): string {
  const doc = new YAML.Document(orderedMeta(meta));
  const map = doc.contents;
  if (map && YAML.isMap(map)) {
    for (const pair of map.items) {
      if (pair.value && YAML.isSeq(pair.value)) {
        (pair.value as { flow: boolean }).flow = true;
      }
    }
  }
  return `---\n${doc.toString({ flowCollectionPadding: false })}---\n`;
}

/** `---\nte: <id>\n---\n` + body (withTeTag for a file without frontmatter). */
function withTeTag(body: string, id: string): string {
  return `---\nte: ${id}\n---\n${body}`;
}

type ItemStatus =
  | "draft"
  | "ready"
  | "hold"
  | "in_progress"
  | "in_review"
  | "waiting"
  | "done"
  | "dropped";
type ItemKind =
  | "epic"
  | "task"
  | "bug"
  | "wish"
  | "spike"
  | "review"
  | "idea"
  | "feature"
  | "discussion";

const FILE_PREFIX: Record<ItemKind, string> = {
  epic: "PHASE",
  task: "TASK",
  bug: "BUG",
  wish: "WISH",
  spike: "SPIKE",
  review: "REVIEW",
  idea: "IDEA",
  feature: "FE",
  discussion: "DISC",
};

const DISCUSSION_SECTIONS = [
  "Participants",
  "Context",
  "Key points",
  "Decisions reached",
  "Open questions",
  "Guidelines",
  "Actions",
] as const;

interface Spec {
  kind: ItemKind;
  status: ItemStatus;
  project: string;
  depends_on?: string[];
  parent?: string;
  relates?: string[];
  found_by?: string[];
  feature?: string;
  tier?: Tier;
  authored_tier?: Tier;
  attempts?: number;
  domains?: string[];
  touches?: string[];
  targets?: string[];
  archived?: boolean;
  star?: string;
  question?: "human" | "peer";
  review?: boolean;
  checks?: { name: string; repo: string; run: string; timeout?: number }[];
  claim?: { holder: string; tier?: Tier };
  simple_section?: boolean;
  simple_file?: boolean;
}

interface Item extends Spec {
  id: string;
  title: string;
  summary: string;
  source: string;
  created: string;
  updated: string;
}

// ---------- the generator ----------

const BASE_MS = Date.parse("2026-01-05T08:00:00.000Z");
const iso = (offsetMin: number) => new Date(BASE_MS + offsetMin * 60_000).toISOString();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function generate(opts: {
  seed: number;
  size: "small" | "large";
}): Map<string, string> {
  const r = mulberry32(opts.seed);
  const files = new Map<string, string>();
  const usedTitles = new Set<string>();

  const title = (): string => {
    for (;;) {
      const t = `${pick(r, VERBS)} the ${pick(r, NOUNS)} ${pick(r, DETAILS)}`;
      if (!usedTitles.has(t)) {
        usedTitles.add(t);
        return t;
      }
    }
  };

  const summary = (t: string, kind: ItemKind) =>
    `${t} — fake ${kind} content for tests. The ${pick(r, NOUNS)} keeps the ` +
    `${pick(r, NOUNS)} ${pick(r, DETAILS)}; nothing here maps to a real system.`;

  // per-project per-file-kind numbering (TASK-01, BUG-01, …)
  const counters = new Map<string, number>();
  const fileName = (project: string, kind: ItemKind, t: string): string => {
    const p = FILE_PREFIX[kind];
    const key = `${project}/${p}`;
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    return `${p}-${String(n).padStart(2, "0")}-${slugify(t)}.md`;
  };

  // per-project id allocation
  const idCounters = new Map<string, number>();
  const projectPrefix: Record<string, string> = { alpha: "FA", beta: "FB" };
  const alloc = (project: string): string => {
    const n = (idCounters.get(project) ?? 0) + 1;
    idCounters.set(project, n);
    return `${projectPrefix[project]}-${String(n).padStart(4, "0")}`;
  };

  // ---- the item plan: small covers every type and status; large multiplies it ----
  const specs: Spec[] = [
    // alpha epic with a depends_on chain across its parts
    { kind: "epic", status: "ready", project: "alpha", feature: "@FB1", domains: ["flux"] },
    {
      kind: "task",
      status: "done",
      project: "alpha",
      parent: "@FA1",
      domains: ["flux"],
      simple_file: true,
    },
    {
      kind: "task",
      status: "in_review",
      project: "alpha",
      parent: "@FA1",
      depends_on: ["@FA2"],
      domains: ["flux", "halo"],
      tier: "heavy",
      review: true,
      claim: { holder: "fake-coder@fakebox#0a1b", tier: "heavy" },
      touches: ["fake_repo: src/**"],
      targets: ["@fake_repo:src/**"],
      checks: [{ name: "fake build", repo: "fake_repo", run: "echo build ok", timeout: 60 }],
    },
    {
      kind: "task",
      status: "ready",
      project: "alpha",
      parent: "@FA1",
      depends_on: ["@FA3"],
      relates: ["@FA7"],
      domains: ["halo"],
      touches: ["fake_repo: src/**"],
      targets: ["@fake_repo:src/**"],
    },
    {
      kind: "spike",
      status: "in_progress",
      project: "alpha",
      domains: ["lattice"],
      tier: "standard",
      claim: { holder: "fake-coder@fakebox#7e2d", tier: "standard" },
      touches: ["fake_repo: docs/**"],
      targets: ["@fake_repo:docs/**"],
    },
    {
      kind: "task",
      status: "waiting",
      project: "alpha",
      depends_on: ["@FA2"],
      domains: ["quanta"],
      question: "human",
      claim: { holder: "fake-coder@fakebox#7e2d", tier: "standard" },
    },
    { kind: "idea", status: "draft", project: "alpha", domains: ["halo"] },
    { kind: "task", status: "hold", project: "alpha", domains: ["drift"], star: "yellow" },
    {
      kind: "task",
      status: "done",
      project: "alpha",
      domains: ["ember"],
      archived: true,
    },
    // beta: the second project
    {
      kind: "feature",
      status: "draft",
      project: "beta",
      relates: ["@FA7"],
      domains: ["flux", "quanta"],
      simple_section: true,
    },
    { kind: "epic", status: "draft", project: "beta", feature: "@FB1", domains: ["quanta"] },
    {
      kind: "bug",
      status: "in_progress",
      project: "beta",
      found_by: ["@FA2"],
      relates: ["@FB4"],
      domains: ["drift", "bug"],
      tier: "light",
      authored_tier: "light",
      attempts: 1,
      question: "peer",
      claim: { holder: "fake-fixer@fakebox#b3f9", tier: "light" },
      touches: ["fake_repo: lib/**"],
      targets: ["@fake_repo:lib/**"],
    },
    { kind: "discussion", status: "ready", project: "beta", domains: ["lattice"] },
    { kind: "wish", status: "draft", project: "beta", relates: ["@FB4"], domains: ["ember"] },
    { kind: "review", status: "dropped", project: "beta", domains: ["halo"] },
    { kind: "spike", status: "done", project: "beta", domains: ["flux"] },
    { kind: "task", status: "ready", project: "beta", domains: ["quanta"], tier: "light" },
  ];

  // large size: extend the same plan with more of everything — deeper dep
  // chains, a second done epic's parts, more source documents, extra flags.
  if (opts.size === "large") {
    const more: Spec[] = [
      // second alpha epic (FA-0010) — finished, all parts done
      { kind: "epic", status: "done", project: "alpha", domains: ["lattice"] },
      { kind: "task", status: "done", project: "alpha", parent: "@FA10", domains: ["lattice"] },
      { kind: "bug", status: "done", project: "alpha", parent: "@FA10", domains: ["bug", "lattice"] },
      {
        kind: "task",
        status: "dropped",
        project: "alpha",
        parent: "@FA10",
        domains: ["drift"],
      },
      // longer depends_on chain: FA-0015 waits on FA-0014, FA-0016 on FA-0015
      {
        kind: "task",
        status: "done",
        project: "alpha",
        depends_on: ["@FA10"],
        domains: ["halo"],
      },
      {
        kind: "task",
        status: "ready",
        project: "alpha",
        depends_on: ["@FA14"],
        domains: ["halo"],
      },
      {
        kind: "task",
        status: "draft",
        project: "alpha",
        depends_on: ["@FA15"],
        domains: ["halo"],
        authored_tier: "light",
      },
      {
        kind: "bug",
        status: "ready",
        project: "alpha",
        found_by: ["@FA14"],
        domains: ["bug", "halo"],
        star: "red",
      },
      { kind: "idea", status: "ready", project: "alpha", domains: ["flux"] },
      { kind: "discussion", status: "draft", project: "alpha", domains: ["quanta"] },
      {
        kind: "task",
        status: "waiting",
        project: "alpha",
        domains: ["ember"],
        question: "human",
        claim: { holder: "fake-coder@fakebox#7e2d", tier: "standard" },
      },
      {
        kind: "task",
        status: "in_review",
        project: "alpha",
        review: true,
        domains: ["drift"],
        claim: { holder: "fake-coder@fakebox#0a1b", tier: "standard" },
      },
      // beta extras
      { kind: "feature", status: "ready", project: "beta", domains: ["lattice"] },
      {
        kind: "task",
        status: "in_progress",
        project: "beta",
        depends_on: ["@FB7"],
        domains: ["lattice"],
        claim: { holder: "fake-coder@fakebox#0a1b", tier: "standard" },
      },
      {
        kind: "bug",
        status: "waiting",
        project: "beta",
        domains: ["bug", "quanta"],
        question: "human",
        claim: { holder: "fake-fixer@fakebox#b3f9", tier: "light" },
      },
      { kind: "spike", status: "dropped", project: "beta", domains: ["drift"] },
      { kind: "wish", status: "ready", project: "beta", domains: ["ember"], star: "green" },
      { kind: "review", status: "done", project: "beta", domains: ["halo"] },
      { kind: "idea", status: "dropped", project: "beta", domains: ["flux"] },
      { kind: "task", status: "hold", project: "beta", domains: ["quanta"] },
      {
        kind: "task",
        status: "done",
        project: "beta",
        depends_on: ["@FB7"],
        domains: ["lattice"],
        archived: true,
      },
    ];
    specs.push(...more);
  }

  // ---- resolve @ref placeholders to real ids, allocate files + timestamps ----
  // refs like @FA3 name the 3rd alpha spec — its allocated id is FA-0003
  const refToId = new Map<string, string>();
  const items = specs.map((s) => ({ ...s, id: alloc(s.project) }) as Item);
  {
    const perProject = new Map<string, number>();
    specs.forEach((s, i) => {
      const n = (perProject.get(s.project) ?? 0) + 1;
      perProject.set(s.project, n);
      refToId.set(`@${projectPrefix[s.project]}${n}`, items[i].id);
    });
  }
  const ref = (x: string): string => {
    const hit = refToId.get(x);
    if (!hit) throw new Error(`bad spec ref ${x}`);
    return hit;
  };

  const statusDir = (s: ItemStatus): string =>
    s === "done" ? "done" : s === "dropped" ? "dropped" : "";

  items.forEach((it, i) => {
    it.title = title();
    it.summary = summary(it.title, it.kind);
    it.created = iso(60 + i * 37);
    it.updated = iso(90 + i * 37);
    const dir = statusDir(it.status);
    const name = fileName(it.project, it.kind, it.title);
    it.source = dir ? `${it.project}/${dir}/${name}` : `${it.project}/${name}`;
    it.depends_on = it.depends_on?.map(ref);
    it.parent = it.parent ? ref(it.parent) : undefined;
    it.relates = it.relates?.map(ref);
    it.found_by = it.found_by?.map(ref);
    it.feature = it.feature ? ref(it.feature) : undefined;
  });

  // ---- task files ----
  const record = (k: ItemKind) => k === "idea" || k === "discussion" || k === "feature";
  for (const it of items) {
    const block: string[] = [];
    if (!record(it.kind)) {
      block.push(`**Depends on:** ${it.depends_on?.length ? it.depends_on.join(", ") : "nothing"}`);
      if (it.parent) block.push(`**Parent:** ${it.parent}`);
    }
    if (it.relates?.length) block.push(`**Relates:** ${it.relates.join(", ")}`);
    if (it.found_by?.length) block.push(`**Found by:** ${it.found_by.join(", ")}`);
    if (!record(it.kind))
      block.push(`**Touches:** ${it.touches?.length ? it.touches.join("; ") : "TBD"}`);
    const checks = it.checks?.length
      ? `${YAML.stringify(it.checks).trimEnd()}\n`
      : "";
    const body = [
      `# ${it.title}`,
      "",
      ...(block.length ? [...block, ""] : []),
      "## Summary",
      it.summary,
      "",
      ...(it.simple_section
        ? ["## Simple", `The fake ${it.kind} keeps the ${pick(r, NOUNS)} in one place.`, ""]
        : []),
      ...(it.kind === "discussion"
        ? DISCUSSION_SECTIONS.flatMap((h) => [
            `## ${h}`,
            h === "Participants" ? "- the human\n- fake agent (agent session)" : `Fake ${h.toLowerCase()} notes — invented for tests.`,
            "",
          ])
        : []),
      ...(record(it.kind)
        ? []
        : [
            "## Acceptance",
            `- [ ] the ${pick(r, NOUNS)} stays stable ${pick(r, DETAILS)}`,
            `- [ ] the fake check suite passes`,
            "",
          ]),
      ...(record(it.kind) || !checks ? [] : ["## Checks", checks]),
      "## Artifacts",
      "",
      "## Notes",
      "",
    ].join("\n");
    files.set(it.source, withTeTag(body, it.id));
    if (it.simple_file) {
      files.set(
        it.source.replace(/\.md$/, ".simple.md"),
        withTeTag(
          `# ${it.title} (simple)\n\nThe fake ${it.kind} keeps the ${pick(r, NOUNS)} in one place.\n`,
          it.id,
        ),
      );
    }
    if (it.kind === "discussion") {
      files.set(
        it.source.replace(/\.md$/, ".transcript.md"),
        [
          "## User",
          "",
          `Can the ${pick(r, NOUNS)} survive a retry?`,
          "",
          "## Assistant",
          "",
          `Yes — the fake ${pick(r, NOUNS)} is restart-safe. This transcript is invented test content.`,
          "",
          "## User",
          "",
          "Write it down as a discussion.",
          "",
          "## Assistant",
          "",
          `Saved — the ${pick(r, NOUNS)} detail lives in the distilled summary.`,
          "",
        ].join("\n"),
      );
    }
  }

  // ---- .teamengage state ----
  const plans = ".teamengage";

  // workspace.yaml — two projects, domains, one ops target, one folder resource
  const workspace: Record<string, unknown> = {
    name: "fake_ws",
    prefix: "FW",
    plans: ".teamengage",
    sync: "manual",
    mode: "overlay",
    autonomy: "solo",
    commit: false,
    review_unblocks: true,
    stale_after: "24h",
    ignore: ["README.md"],
    domains: Object.fromEntries(
      DOMAIN_POOL.map((d, i) => [
        d,
        { description: `Fake domain ${d} — generated test content.`, color: `hsl(${(i * 60) % 360} 55% 45%)` },
      ]),
    ),
    targets: {
      "fake-box": {
        title: "the fake target box",
        service: "fake-svc",
        env: "test",
        probe: 'echo "fake-svc 1.0.0"',
      },
    },
    resources: { fake_repo: { kind: "folder", path: "fake_repo" } },
    projects: { alpha: { prefix: "FA" }, beta: { prefix: "FB" } },
    links: {},
    repos: [],
  };
  files.set(join(plans, "workspace.yaml"), YAML.stringify(workspace));
  files.set(join(plans, ".gitignore"), "*.tmp\nworktrees/\n");

  // item files
  for (const it of items) {
    const meta: Record<string, unknown> = {
      id: it.id,
      type: it.kind,
      title: it.title,
      status: it.status,
      project: it.project,
      domains: it.domains ?? [],
      targets: it.targets ?? [],
      depends_on: it.depends_on ?? [],
      parent: it.parent,
      feature: it.feature,
      relates: it.relates ?? [],
      found_by: it.found_by,
      priority: 2,
      version: 1,
      created: it.created,
      updated: it.updated,
      legacy_id: it.source.split("/").pop()!.replace(/\.md$/, ""),
      source: it.source,
      simple_source: it.simple_file ? it.source.replace(/\.md$/, ".simple.md") : undefined,
      tier: it.tier,
      authored_tier: it.authored_tier,
      attempts: it.attempts,
      star_color: it.star,
      starred_at: it.star ? it.updated : undefined,
      archived: it.archived ? true : undefined,
      archived_at: it.archived ? it.updated : undefined,
      finished_at: it.status === "done" || it.status === "dropped" ? it.updated : undefined,
    };
    if (it.question === "human") {
      meta.question = {
        text: `Does the ${pick(r, NOUNS)} need a second pass, or is one enough?`,
        context: `The fake ${pick(r, NOUNS)} can run once or twice — invented question for tests.`,
        options: ["one pass", "two passes"],
        asked_by: it.claim?.holder ?? "fake-coder@fakebox#0a1b",
        asked_at: it.updated,
      };
    } else if (it.question === "peer") {
      meta.question = {
        text: `Which fake ${pick(r, NOUNS)} should the fix touch first?`,
        asked_by: it.claim?.holder ?? "fake-fixer@fakebox#b3f9",
        asked_at: it.updated,
        to: "peer",
        peer_tier: it.tier ?? "standard",
      };
    }
    if (it.review) {
      meta.submitted_model = "fake-heavy-v1";
      meta.ai_review = {
        verdict: "ok",
        reviewed_by: "fake-reviewer@fakebox#9f2c",
        reviewed_at: it.updated,
        reviewer_tier: "standard",
        reviewer_model: "fake-quick-v1",
        summary:
          "The fake submission covers every acceptance item the reviewer could check. The human keeps the final call.",
        needs_human: true,
        ask_human: {
          problem: `the fake ${pick(r, NOUNS)} change is verified but the box it deploys to is invented`,
          recommendation: "accept when the fake target looks right to you",
          options: ["accept", "send back"],
        },
      };
      meta.findings = [
        {
          text: `the ${pick(r, NOUNS)} edge case is noted but not covered — a follow-up may be wanted`,
          where: `${it.source}`,
          severity: "should",
        },
      ];
    }
    const log: string[] = [`- ${it.created} daemon approved plan`];
    if (it.claim) log.push(`- ${it.updated} ${it.claim.holder} claimed`);
    if (it.question === "human") log.push(`- ${it.updated} ${it.claim?.holder ?? "agent"} asked the human`);
    if (it.status === "in_review") {
      log.push(`- ${it.updated} ${it.claim?.holder ?? "agent"} submitted for review`);
      log.push(`- ${it.updated} fake-reviewer@fakebox#9f2c ai-reviewed ok (needs the human's call)`);
    }
    if (it.status === "done") log.push(`- ${it.updated} human accepted`);
    if (it.status === "dropped") log.push(`- ${it.updated} human dropped the item`);
    if (it.status === "hold") log.push(`- ${it.updated} human put the item on hold`);
    const sections: string[] = [`## Log\n${log.join("\n")}\n`];
    if (it.status === "in_review") {
      sections.push(
        `## Evidence\n- provides: fake ${it.kind} output for the ${pick(r, NOUNS)}\n- tests: fake check suite — 3/3 passed\n`,
        `## For the human\n- summary: the fake ${pick(r, NOUNS)} is verified ${pick(r, DETAILS)}\n`,
        `## Review\n- ${it.updated} fake-reviewer@fakebox#9f2c ok — needs your call — the fake work is verified, the deploy target is invented\n`,
      );
    }
    if (it.status === "waiting") {
      sections.push(`## Question\n${(meta.question as { text: string }).text}\n`);
    }
    files.set(
      join(plans, "items", it.id.split("-")[0], `${it.id}.md`),
      `${frontmatter(meta)}${sections.join("")}`,
    );
  }

  // claims — one per claimed item
  for (const it of items) {
    if (!it.claim) continue;
    files.set(
      join(plans, "claims", `${it.id}.yaml`),
      YAML.stringify({
        item: it.id,
        holder: it.claim.holder,
        actor: "agent",
        machine: "fakebox",
        targets: it.targets ?? [],
        claimed_at: it.created,
        last_seen: it.updated,
        tier: it.claim.tier,
        paths: {},
      }),
    );
  }

  // decisions — one D-record answering an earlier question on the waiting item
  const waiting = items.find((i) => i.status === "waiting");
  if (waiting) {
    files.set(
      join(plans, "decisions", "D-0001.md"),
      `${frontmatter({
        id: "D-0001",
        title: "one pass is enough",
        version: 1,
        created: waiting.created.slice(0, 10),
        item: waiting.id,
        decided_by: "human",
        question: `Does the ${pick(r, NOUNS)} need a second pass, or is one enough?`,
        options: ["one pass", "two passes"],
      })}\n## Question\nDoes the ${pick(r, NOUNS)} need a second pass, or is one enough?\n\nOptions:\n1. one pass\n2. two passes\n\n## Answer\none pass is enough\n`,
    );
  }
  if (opts.size === "large") {
    const anchor = items.find((i) => i.kind === "epic");
    const anchor2 = items.find((i) => i.status === "hold");
    for (const [n, it, answer] of [
      [2, anchor, "keep the fake format"],
      [3, anchor2, "hold until the fake window opens"],
    ] as const) {
      if (!it) continue;
      files.set(
        join(plans, "decisions", `D-000${n}.md`),
        `${frontmatter({
          id: `D-000${n}`,
          title: answer,
          version: 1,
          created: it.created.slice(0, 10),
          item: it.id,
          decided_by: "human",
        })}\n## Question\nSee ${it.id}.\n\n## Answer\n${answer}\n`,
      );
    }
  }

  // lessons — one file per fake domain used, oldest first
  const lessonDomains = opts.size === "large" ? DOMAIN_POOL.slice(0, 3) : DOMAIN_POOL.slice(0, 1);
  for (const d of lessonDomains) {
    files.set(
      join(plans, "lessons", `${d}.md`),
      `# lessons — #${d}\n\n` +
        `- ${iso(120).slice(0, 10)} fake-coder@fakebox#0a1b — the fake ${pick(r, NOUNS)} loses its ` +
        `state on restart — write it to the ${pick(r, NOUNS)} first\n`,
    );
  }

  // ops — one playbook + one succeeded job (large adds a failed second job)
  const playbook = YAML.stringify({
    name: "fake-update",
    title: "Fake module update",
    description: "Update the fake module on the fake box — generated test content.",
    target: "fake-box",
    start: "agent",
    min_tier: "light",
    params: [{ name: "release", required: false, default: "" }],
    steps: [
      { id: "version-check", kind: "check", run: 'echo "fake-svc 1.0.0"', expect_exit: 0, timeout: "30s" },
      { id: "update", kind: "cmd", run: 'echo "updating fake-svc"', timeout: "5m" },
      { id: "confirm", kind: "gate", instruction: "Confirm the fake module shows the new version." },
    ],
    version_from: "version-check",
  });
  files.set("ops/fake-update.playbook.yaml", playbook);
  const playbookSha = sha256(playbook);
  files.set(
    join(plans, "ops", "jobs", "fakebox", "fakebox-0001.yaml"),
    YAML.stringify({
      id: "fakebox-0001",
      machine: "fakebox",
      playbook: "fake-update",
      playbook_sha256: playbookSha,
      target: "fake-box",
      kind: "run",
      status: "succeeded",
      params: { release: "" },
      started: { ts: iso(400), by: "human" },
      cursor: 2,
      version: "fake-svc 1.0.0",
      steps: [
        {
          id: "version-check",
          status: "passed",
          exit_code: 0,
          output_tail: "fake-svc 1.0.0\n",
          started: iso(401),
          ended: iso(401),
        },
        {
          id: "update",
          status: "passed",
          exit_code: 0,
          output_tail: "updating fake-svc\n",
          started: iso(402),
          ended: iso(403),
        },
        {
          id: "confirm",
          status: "passed",
          evidence: "Confirmed on the fake box — invented evidence.",
          started: iso(404),
          ended: iso(410),
        },
      ],
    }),
  );
  if (opts.size === "large") {
    files.set(
      join(plans, "ops", "jobs", "fakebox", "fakebox-0002.yaml"),
      YAML.stringify({
        id: "fakebox-0002",
        machine: "fakebox",
        playbook: "fake-update",
        playbook_sha256: playbookSha,
        target: "fake-box",
        kind: "run",
        status: "failed",
        params: { release: "" },
        started: { ts: iso(500), by: "human" },
        cursor: 1,
        steps: [
          {
            id: "version-check",
            status: "passed",
            exit_code: 0,
            output_tail: "fake-svc 1.0.0\n",
            started: iso(501),
            ended: iso(501),
          },
          {
            id: "update",
            status: "failed",
            exit_code: 1,
            output_tail: "fake update failed — invented failure\n",
            started: iso(502),
            ended: iso(503),
          },
          { id: "confirm", status: "pending" },
        ],
      }),
    );
  }

  // verify result for the reviewed item (GL-0358 verify/<ID>.yaml)
  const reviewed = items.find((i) => i.status === "in_review");
  if (reviewed?.checks?.length) {
    files.set(
      join(plans, "verify", `${reviewed.id}.yaml`),
      YAML.stringify({
        item: reviewed.id,
        results: [
          {
            check: reviewed.checks[0].name,
            exit_code: 0,
            passed: true,
            commit: sha256(`fake commit ${reviewed.id}`).slice(0, 40),
            at: reviewed.updated,
            actor: reviewed.claim?.holder ?? "fake-coder@fakebox#0a1b",
          },
        ],
      }),
    );
  }

  // a fake code repo the folder resource points at (no .md — never scanned)
  files.set("fake_repo/README.txt", "Fake repo — generated test content, not a real project.\n");
  files.set(
    "fake_repo/src/fake_module.ts",
    `// Fake module — generated test content.\nexport const FAKE_VERSION = "1.0.0";\n`,
  );
  files.set("fake_repo/docs/fake-notes.txt", "Fake docs for the fake module.\n");
  files.set("fake_repo/lib/fake-lib.txt", "Fake lib notes for the fake module.\n");

  // root README — listed in workspace.yaml ignore:, never treated as a task
  files.set(
    "README.md",
    "# Fake workspace\n\nGenerated by `npm run fake-workspace`. Every file here is invented " +
      "test content — no real tasks, no real repos.\n",
  );

  return files;
}

// ---------- CLI ----------

function parseArgs(argv: string[]): { out: string; seed: number; size: "small" | "large" } {
  const opt = (n: string): string | undefined => {
    const i = argv.indexOf(n);
    return i === -1 ? undefined : argv[i + 1];
  };
  const out = opt("--out");
  if (!out) throw new Error("usage: fake-workspace --out <dir> [--seed <n>] [--size small|large]");
  const seed = Number(opt("--seed") ?? "1");
  if (!Number.isInteger(seed)) throw new Error("--seed must be an integer");
  const size = (opt("--size") ?? "small") as "small" | "large";
  if (size !== "small" && size !== "large") throw new Error("--size must be small or large");
  return { out, seed, size };
}

function main(): number {
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  if (existsSync(opts.out) && readdirSync(opts.out).length > 0) {
    process.stderr.write(`refusing to write into non-empty folder ${opts.out}\n`);
    return 2;
  }
  const files = generate(opts);
  for (const [rel, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const abs = join(opts.out, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  const items = [...files.keys()].filter((f) => f.startsWith(".teamengage/items/")).length;
  process.stdout.write(
    `fake workspace written to ${opts.out} — seed ${opts.seed}, size ${opts.size}, ${items} items, ${files.size} files\n`,
  );
  return 0;
}

// run only as a script (imported by tests for `generate`)
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main());
}
