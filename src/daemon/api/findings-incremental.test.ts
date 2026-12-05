import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { parseClaimFile } from "../../core/claims/claims.js";
import { WorkspaceOps } from "./ops.js";
import { FakeClock } from "../../core/clock/clock.js";
import type { Finding } from "../../core/validate/validate.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0569 / LC4: findings() recomputes only the items a write delta names
 * plus their referrers — the result must equal a full recompute. These
 * tests hammer the index with random edits and compare the incremental
 * answer against a forced full pass after every write.
 */

let home: string;
let plans: string;
let wsr: WorkspaceRuntime;
let store: PlansStore;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let clock: FakeClock;

const STATUSES = [
  "draft",
  "ready",
  "hold",
  "in_progress",
  "waiting",
  "in_review",
  "done",
  "dropped",
];
const IDS = Array.from({ length: 14 }, (_, i) => `WS-${String(i + 1).padStart(4, "0")}`);

/** mulberry32 — a seeded PRNG so a failure replays exactly. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function itemPath(id: string): string {
  return join(plans, "items", "WS", `${id}.md`);
}

function writeItem(
  id: string,
  opts: {
    status?: string;
    type?: string;
    depends_on?: string[];
    parent?: string;
    relates?: string[];
    title?: string;
  } = {},
): void {
  const extra: string[] = [];
  if (opts.depends_on?.length) extra.push(`depends_on: [${opts.depends_on.join(", ")}]`);
  if (opts.parent) extra.push(`parent: ${opts.parent}`);
  if (opts.relates?.length) extra.push(`relates: [${opts.relates.join(", ")}]`);
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    itemPath(id),
    `---\nid: ${id}\ntype: ${opts.type ?? "task"}\ntitle: ${opts.title ?? id}\nstatus: ${opts.status ?? "ready"}\nversion: 1\n${extra.join("\n")}${extra.length ? "\n" : ""}---\n\n## Summary\nx\n`,
  );
}

/** Force the next findings() to take the full-rebuild path. */
async function fullFindings(): Promise<Finding[]> {
  const st = (
    ops as unknown as { findingsState(): { seeded: boolean; version: number } }
  ).findingsState();
  st.seeded = false;
  st.version = -1;
  return ops.findings();
}

async function expectIncrementalEqualsFull(label: string): Promise<void> {
  const inc = await ops.findings();
  const full = await fullFindings();
  expect(inc, `${label}: incremental findings differ from a full recompute`).toEqual(full);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-findings-inc-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\ndomains:\n  teamengage: { keywords: [teamengage] }\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // a linked web: WS-0002 depends on WS-0001, WS-0003 parents WS-0001,
  // WS-0004 relates WS-0001 — edits to WS-0001 must reach all three
  writeItem("WS-0001", { status: "done", type: "epic" });
  writeItem("WS-0002", { status: "in_progress", depends_on: ["WS-0001"] });
  writeItem("WS-0003", { status: "ready", parent: "WS-0001" });
  writeItem("WS-0004", { status: "draft", relates: ["WS-0001"] });
  for (const id of IDS.slice(4)) writeItem(id, { status: "ready" });

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock("2026-12-01T00:00:00Z");
  store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("incremental findings (TE-0569)", () => {
  it("a depends_on target's status change reaches the dependent's findings", async () => {
    await expectIncrementalEqualsFull("baseline");
    // WS-0002 (in_progress) depends on WS-0001 — reopening the dep must
    // surface started_on_open_dep on WS-0002 through the referrer edge
    writeItem("WS-0001", { status: "ready", type: "epic" });
    await ops.index.upsertFile(itemPath("WS-0001"));
    const findings = await ops.findings();
    expect(
      findings.some((f) => f.kind === "started_on_open_dep" && f.item === "WS-0002"),
      "dependent's started_on_open_dep finding missing after dep reopened",
    ).toBe(true);
    await expectIncrementalEqualsFull("dep reopened");
    // and back — the finding must clear, not linger in the cache
    writeItem("WS-0001", { status: "done", type: "epic" });
    await ops.index.upsertFile(itemPath("WS-0001"));
    const after = await ops.findings();
    expect(after.some((f) => f.kind === "started_on_open_dep" && f.item === "WS-0002")).toBe(false);
    await expectIncrementalEqualsFull("dep done again");
  });

  it("random edits: incremental findings equal a full recompute after every write", async () => {
    const rand = prng(0x569);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
    for (let step = 0; step < 60; step++) {
      const roll = rand();
      const id = pick(IDS);
      if (roll < 0.55) {
        // rewrite one item — random status, type, and ref fields
        const others = IDS.filter((x) => x !== id);
        writeItem(id, {
          status: pick(STATUSES),
          type: rand() < 0.85 ? "task" : pick(["bug", "epic"]),
          depends_on: rand() < 0.5 ? [pick(others)] : undefined,
          parent: rand() < 0.15 ? pick(others) : undefined,
          relates: rand() < 0.3 ? [pick(others), pick(others)] : undefined,
          title: rand() < 0.2 ? `t-${step}` : id,
        });
        await ops.index.upsertFile(itemPath(id));
      } else if (roll < 0.65) {
        // remove an item — its referrers must drop the dangling_ref finding
        const path = itemPath(id);
        if (existsSync(path)) {
          unlinkSync(path);
          ops.index.removeFile(path);
        }
      } else if (roll < 0.75) {
        // bring a removed item back
        writeItem(id, { status: pick(STATUSES) });
        await ops.index.upsertFile(itemPath(id));
      } else if (roll < 0.9) {
        // claim churn — the claim set feeds workspace findings and deltas
        if (rand() < 0.5) {
          const text = [
            `item: ${id}`,
            "holder: agent-a",
            "actor: agent",
            "machine: test",
            `claimed_at: ${clock.iso()}`,
            `last_seen: ${clock.iso()}`,
            "targets: []",
            "",
          ].join("\n");
          const cpath = join(plans, "claims", `${id}.yaml`);
          writeFileSync(cpath, text);
          await ops.index.setClaim(parseClaimFile(text, cpath));
        } else {
          await ops.index.setClaim(null, id);
        }
      } else {
        // a no-op write — the delta is empty, findings must not change
        writeItem(id, {
          status: ops.index.get(id)?.meta.status ?? "ready",
          type: ops.index.get(id)?.meta.type ?? "task",
        });
        await ops.index.upsertFile(itemPath(id));
      }
      await expectIncrementalEqualsFull(`step ${step}`);
    }
  });

  it("a failed assembly leaves the cache on the old version — the next call recomputes", async () => {
    // TE-0573: findings() must not stamp the new ChangeLog version before
    // assembleFindings succeeds, or a throw would let the next call serve
    // the stale result as if the new version were processed
    await ops.findings();
    const seeded = await ops.findings();
    // a write the next pass must see: WS-0099 depends on a missing id
    writeItem("WS-0099", { status: "ready", depends_on: ["WS-9999"] });
    await ops.index.upsertFile(itemPath("WS-0099"));
    const opsAny = ops as unknown as { deadClaimFindings: () => Finding[] };
    const orig = opsAny.deadClaimFindings;
    opsAny.deadClaimFindings = () => {
      throw new Error("injected findings failure");
    };
    try {
      await expect(ops.findings()).rejects.toThrow("injected findings failure");
    } finally {
      opsAny.deadClaimFindings = orig;
    }
    const findings = await ops.findings();
    const full = await fullFindings();
    expect(
      findings,
      "findings() served the pre-write cache after a failed assembly",
    ).toEqual(full);
    expect(findings, "the write produced no finding change — test proves nothing").not.toEqual(seeded);
  });
});
