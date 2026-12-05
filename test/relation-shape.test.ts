import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { loadPack, resolvePackPath, validatePack, validateRegistry, PackError } from "../src/core/pack/load.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { validate } from "../src/core/validate/validate.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0538 / SV2 — tree shape rules on a relation. The fixture pack is the
 * shipped teamengage pack with a `shape` map injected into its `parent`
 * relation, mirroring the strategy pack's commented `source_types` block
 * (demos/strategy/packs/strategy/pack.yaml): each source type names the
 * target types it may point at — here `task` only under an `epic`, `bug`
 * under an `epic` or a `task`. A source type the map does not name keeps
 * the relation's `to` rule.
 */

const PACK_PATH = join(process.cwd(), "src", "packs", "teamengage", "pack.yaml");

type RawPack = Record<string, unknown>;

function rawPack(): RawPack {
  return YAML.parse(readFileSync(PACK_PATH, "utf8")) as RawPack;
}

/** The parent relation of the fixture pack, with the shape map applied. */
function parentRelation(raw: RawPack): Record<string, unknown> {
  const rel = (raw.relations as Array<Record<string, unknown>>).find((r) => r.id === "parent");
  if (!rel) throw new Error("fixture pack has no 'parent' relation");
  return rel;
}

function shapedRaw(): RawPack {
  const raw = rawPack();
  (raw as { name: string }).name = "shapepack";
  parentRelation(raw).shape = {
    task: ["epic"],
    bug: ["epic", "task"],
  };
  return raw;
}

describe("validatePack — relation shape (TE-0538)", () => {
  it("accepts a shape map keyed on declared source types", () => {
    const pack = validatePack(shapedRaw(), PACK_PATH);
    expect(pack.relations?.find((r) => r.id === "parent")?.shape).toEqual({
      task: ["epic"],
      bug: ["epic", "task"],
    });
  });

  it("refuses a shape key that is not a declared type", () => {
    const raw = shapedRaw();
    parentRelation(raw).shape = { goblin: ["epic"] };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/shape names undeclared source type 'goblin'/);
  });

  it("refuses a shape target that is not a declared type", () => {
    const raw = shapedRaw();
    parentRelation(raw).shape = { task: ["goblin"] };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/shape targets undeclared type 'goblin'/);
  });

  it("refuses a malformed pack:type shape entry", () => {
    const raw = shapedRaw();
    parentRelation(raw).shape = { task: [":epic"] };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/shape targets malformed type/);
  });

  it("registry validation resolves a shape pack:type entry", () => {
    const raw = shapedRaw();
    parentRelation(raw).shape = { task: ["shapepack:epic"] };
    const pack = validatePack(raw, PACK_PATH);
    // the kernel pack's dormant `apps:`/`ops:` refs resolve through
    // alsoResolve — the same list loadWorkspacePacks hands the registry
    // (`touches` context shows `installed_on`, an ops relation)
    const dormant = [loadPack(resolvePackPath("apps")), loadPack(resolvePackPath("ops"))];
    const reg = validateRegistry([pack], { alsoResolve: dormant });
    expect(reg.get("shapepack")?.relations?.find((r) => r.id === "parent")?.shape).toEqual({
      task: ["shapepack:epic"],
    });
  });

  it("registry validation refuses a shape entry naming an unknown pack", () => {
    const raw = shapedRaw();
    parentRelation(raw).shape = { task: ["nosuchpack:epic"] };
    const pack = validatePack(raw, PACK_PATH);
    const dormant = [loadPack(resolvePackPath("apps")), loadPack(resolvePackPath("ops"))];
    expect(() => validateRegistry([pack], { alsoResolve: dormant })).toThrow(PackError);
    expect(() => validateRegistry([pack], { alsoResolve: dormant })).toThrow(/shape targets unknown pack 'nosuchpack'/);
  });
});

// ---------------------------------------------------------------------------
// write-time refusal + validate finding — a workspace running the shaped pack
// ---------------------------------------------------------------------------

let home: string;
let plans: string;
let store: PlansStore;
let ops: WorkspaceOps;

function item(id: string, type: string, extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ready\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-shape-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(root, "packs", "shapepack"), { recursive: true });
  writeFileSync(join(root, "packs", "shapepack", "pack.yaml"), YAML.stringify(shapedRaw()));
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "shapepack", "screens"), { recursive: true });
  copyFileSync(
    join(dirname(PACK_PATH), "screens", "plans.js"),
    join(root, "packs", "shapepack", "screens", "plans.js"),
  );
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [shapepack]\nresources: {}\n",
  );
  item("WS-0001", "epic");
  item("WS-0002", "task");
  item("WS-0003", "task");
  item("WS-0004", "bug");
  item("WS-0006", "wish");
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("shape write-time refusal (TE-0538)", () => {
  it("propose refuses a wrong-typed parent and names the allowed types", async () => {
    // WS-0002 is a task — the shape admits only epic parents for a task
    await expect(
      ops.propose([{ type: "task", title: "bad child", parent: "WS-0002", domains: ["test"] }], "human"),
    ).rejects.toThrow(/'parent' ref 'WS-0002' targets 'task' — 'task' may only point at epic/);
  });

  it("propose accepts a parent the shape admits", async () => {
    const r = await ops.propose([{ type: "task", title: "good child", parent: "WS-0001", domains: ["test"] }], "human");
    expect(r.ids).toHaveLength(1);
  });

  it("propose accepts a bug under a task — bug's shape allows epic and task", async () => {
    const r = await ops.propose([{ type: "bug", title: "bug under task", parent: "WS-0003", domains: ["test"] }], "human");
    expect(r.ids).toHaveLength(1);
  });

  it("a source type the map does not name keeps the old behaviour", async () => {
    // epic carries no shape entry — parenting it under a task is not a
    // shape question (the relation's `to` rule stands, unchanged)
    const r = await ops.propose([{ type: "epic", title: "epic under task", parent: "WS-0002", domains: ["test"] }], "human");
    expect(r.ids).toHaveLength(1);
  });

  it("setParent refuses a wrong-typed parent on an existing item", async () => {
    // WS-0006 is a wish — bug's shape admits only epic and task parents
    await expect(ops.setParent("WS-0004", "WS-0006")).rejects.toThrow(
      /'bug' may only point at epic, task/,
    );
  });

  it("setParent accepts an admitted parent", async () => {
    await ops.setParent("WS-0004", "WS-0003"); // bug → task is admitted
    const it = ops.index.get("WS-0004");
    expect(it?.meta.parent).toBe("WS-0003");
  });

  it("a relation without shape is unchanged — relates accepts any ref", async () => {
    await ops.setRelates("WS-0002", ["WS-0004"]);
    expect(ops.index.get("WS-0002")?.meta.relates).toContain("WS-0004");
  });
});

describe("te validate — stored shape breaks (TE-0538)", () => {
  it("reports a hand-edited break as a shape_break finding", async () => {
    // hand-edit: a task parented under a task — write-time checks never ran
    item("WS-0005", "task", "parent: WS-0003\n");
    const path = join(plans, "items", "WS", "WS-0005.md");
    await store.idx.upsertFile(path);
    const findings = validate(store.idx, { now: Date.now() });
    const hit = findings.find((f) => f.kind === "shape_break" && f.item === "WS-0005");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("error");
    expect(hit?.message).toMatch(/'task' allows only epic/);
    expect(hit?.message).toMatch(/'parent' shape/);
  });

  it("reports no shape_break for edges the shape admits", async () => {
    const findings = validate(store.idx, { now: Date.now() });
    // WS-0004 (bug) now parents WS-0003 (task) — admitted by bug's shape
    expect(findings.some((f) => f.kind === "shape_break" && f.item === "WS-0004")).toBe(false);
  });
});
