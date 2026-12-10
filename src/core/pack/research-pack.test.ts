import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import YAML from "yaml";
import {
  expandFrom,
  expandTo,
  loadPack,
  loadWorkspacePacks,
  validatePack,
  validateRegistry,
  type Pack,
} from "./load.js";
import { Index } from "../index/index.js";
import { validate } from "../validate/validate.js";
import {
  transition,
  type Actor,
  type TransitionCtx,
} from "../state/machine.js";
import type { ItemMeta } from "../model/item.js";
import type { Claim } from "../model/claim.js";

/**
 * TE-0701: the research pack — product research in the SE-0073 pack form.
 * `reference` is a document node per product (references/*.reference.md)
 * stamped `active` with no lifecycle; `study` is the claimable work item
 * carrying the full draft → ready → in_progress → in_review → done walk.
 */

const PACK_PATH = "src/packs/research/pack.yaml";
const pack: Pack = loadPack(PACK_PATH, "research");
const rawPack = () => YAML.parse(readFileSync(PACK_PATH, "utf8"));

const NOW = "2026-12-10T12:00:00Z";
const agent: Actor = { kind: "agent", session: "devin@desktop#a1f3", machine: "desktop" };
const peer: Actor = { kind: "agent", session: "claude@desktop#77b0", machine: "desktop" };
const human: Actor = { kind: "human", session: "human", machine: "desktop" };
const ctx = (c: Partial<TransitionCtx> = {}): TransitionCtx => ({ now: NOW, ...c });

/** ItemMeta.parse binds type/status to the module pack — a study's own
 *  vocabulary rides a plain object instead (type-class.test.ts pattern). */
function meta(type: string, status: string): ItemMeta {
  return { id: "RS-0001", type, title: "t", status } as unknown as ItemMeta;
}
function claimOf(holder = agent.session): Claim {
  return {
    item: "RS-0001",
    holder,
    actor: "agent",
    machine: "desktop",
    targets: [],
    claimed_at: NOW,
    last_seen: NOW,
  };
}

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** a workspace opting in to the four packs — pack.yaml files resolve
 *  from the tool's src/packs, so only workspace.yaml is written here */
function makeWorkspace(): { wsRoot: string; plansDir: string } {
  const wsRoot = mkdtempSync(join(tmpdir(), "te-research-ws-"));
  roots.push(wsRoot);
  const plansDir = join(wsRoot, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    "name: ws\nprefix: WS\nplans: .teamengage\npacks: [teamengage, ops, apps, research]\n",
  );
  return { wsRoot, plansDir };
}

describe("the research pack (TE-0701)", () => {
  it("loads with loadPack() and validates with validatePack()", () => {
    expect(pack.name).toBe("research");
    expect(() => validatePack(rawPack(), PACK_PATH)).not.toThrow();
  });

  it("validates in the registry beside teamengage, ops and apps", () => {
    const t = loadPack("src/packs/teamengage/pack.yaml");
    const o = loadPack("src/packs/ops/pack.yaml");
    const a = loadPack("src/packs/apps/pack.yaml");
    expect(() => validateRegistry([pack], { alsoResolve: [t, o, a] })).not.toThrow();
  });

  it("declares the reference document node and the study work type", () => {
    const ref = pack.types.find((t) => t.id === "reference")!;
    expect(ref.claimable).toBe(false);
    expect(ref.files).toBe("references/*.reference.md");
    expect(ref.statuses).toEqual(["active"]);
    expect(ref.initial).toBe("active");
    expect(ref.keys).toEqual(["id", "product", "aliases"]);
    const study = pack.types.find((t) => t.id === "study")!;
    expect(study.claimable).toBe(true);
    expect(study.sections).toEqual(["Sources", "Feature Matrix", "Complaints"]);
  });

  it("a study walks draft → ready → in_progress → in_review → done with the Forge gates", () => {
    const approved = transition(meta("study", "draft"), { type: "approve_plan" }, human, ctx(), pack);
    expect(approved.meta.status).toBe("ready");

    const claimed = transition(
      approved.meta,
      { type: "claim", claim: claimOf() },
      agent,
      ctx({ depsDone: true }),
      pack,
    );
    expect(claimed.meta.status).toBe("in_progress");

    const submitted = transition(
      claimed.meta,
      { type: "submit", note: "matrix + complaints written" },
      agent,
      ctx({ claim: claimOf() }),
      pack,
    );
    expect(submitted.meta.status).toBe("in_review");

    const reviewed = transition(
      submitted.meta,
      { type: "review", verdict: "ok" },
      peer,
      ctx({ claim: claimOf() }),
      pack,
    );
    expect(reviewed.meta.status).toBe("in_review");

    const accepted = transition(reviewed.meta, { type: "accept" }, human, ctx(), pack);
    expect(accepted.meta.status).toBe("done");
  });

  it("the gates refuse what the lifecycle refuses — no claim on ready blocked deps, no submit by a non-holder", () => {
    const ready = meta("study", "ready");
    expect(() =>
      transition(ready, { type: "claim", claim: claimOf() }, agent, ctx({ depsDone: false }), pack),
    ).toThrow();
    const inProgress = meta("study", "in_progress");
    expect(() =>
      transition(inProgress, { type: "submit" }, peer, ctx({ claim: claimOf() }), pack),
    ).toThrow();
  });

  it("a claim on a reference node is refused — it is a document, never worked", () => {
    // the claim rows are study-scoped, so no row governs a reference —
    // the from-status check refuses before claimable is ever read
    expect(() =>
      transition(
        meta("reference", "active"),
        { type: "claim", claim: claimOf() },
        agent,
        ctx({ depsDone: true }),
        pack,
      ),
    ).toThrowError(/cannot claim from active/);
  });

  it("no transition row can move a reference off `active`", () => {
    const terminal = new Set(pack.statuses.filter((s) => s.terminal).map((s) => s.id));
    for (const row of pack.transitions) {
      if (row.types !== undefined && !row.types.includes("reference")) continue;
      if (!expandFrom(row.from, pack.statusIds, terminal).has("active")) continue;
      const to = expandTo(row);
      expect(
        to === null || [...to].every((t) => t === "active"),
        `transition '${row.action}' may not move a reference off active`,
      ).toBe(true);
    }
    // and the concrete status-moving calls refuse outright
    for (const action of ["complete", "drop", "approve_plan"] as const) {
      expect(() =>
        transition(meta("reference", "active"), { type: action }, human, ctx(), pack),
      ).toThrow();
    }
  });

  it("a test workspace with packs: [teamengage, ops, apps, research] loads with no pack errors", async () => {
    const { plansDir } = makeWorkspace();
    const reg = loadWorkspacePacks(plansDir);
    expect([...reg.packs.keys()].sort()).toEqual(["apps", "ops", "research", "teamengage"]);
    expect(reg.primary).toBe("teamengage");
    const idx = await Index.load(plansDir);
    const errors = validate(idx, { webDir: null }).filter((f) => f.severity === "error");
    expect(errors).toEqual([]);
  });

  it("a reference file loads as a node stamped active, never claimable", async () => {
    const { wsRoot, plansDir } = makeWorkspace();
    const dir = join(wsRoot, "references");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "qgroundcontrol.reference.md"),
      [
        "---",
        "id: qgroundcontrol",
        "title: QGroundControl",
        "product: QGroundControl",
        "status: active",
        "url: https://qgroundcontrol.com",
        "aliases: [QGC]",
        "sources:",
        "  - {url: 'https://docs.qgroundcontrol.com', read_on: '2026-12-10'}",
        "---",
        "## About",
        "",
        "The reference GCS.",
        "",
      ].join("\n"),
    );

    const idx = await Index.load(plansDir);
    const node = idx.get("qgroundcontrol")!;
    expect(node).toBeDefined();
    const m = node.meta as Record<string, unknown>;
    expect(m.type).toBe("reference");
    expect(m.status).toBe("active");
    expect(node.ready).toBe(false);
    // te validate reports nothing on the node
    const onNode = validate(idx, { webDir: null }).filter((f) => f.item === "qgroundcontrol");
    expect(onNode).toEqual([]);
  });
});
