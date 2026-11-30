import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Index, type IndexedItem } from "../index/index.js";
import { loadWorkspacePacks, workspacePackNames } from "./load.js";
import type { ItemMeta } from "../model/item.js";

/**
 * TE-0324 (K-d) — the runtime pack registry: `packs:` in workspace.yaml
 * names every pack the workspace loads. Each name resolves at
 * `<task-folder>/packs/<name>/pack.yaml` first, then the tool's src/packs;
 * `validateRegistry` runs once at load and the index resolves every node
 * through the one registry. No `packs:` line keeps the single-teamengage
 * default.
 *
 * The proof fixture: a two-pack workspace — `alpha` (the primary pack,
 * whose `box` container rolls up through `served_by` to `beta:thing`) and
 * `beta` (the second pack a cross-pack relation resolves against).
 */

const roots: string[] = [];

function makePackDir(wsRoot: string, name: string, yaml: string): void {
  const dir = join(wsRoot, "packs", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pack.yaml"), yaml);
}

/** A plans dir (.teamengage) under a fresh ws root, with a packs: line. */
function makeWorkspace(packsLine?: string): { wsRoot: string; plansDir: string } {
  const wsRoot = mkdtempSync(join(tmpdir(), "te-reg-ws-"));
  roots.push(wsRoot);
  const plansDir = join(wsRoot, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    `name: ws\nprefix: WS\n${packsLine ?? ""}`,
  );
  return { wsRoot, plansDir };
}

const ALPHA = `name: alpha
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft], agent: [open, active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: box, container: true}
relations:
  - {id: served_by, field: served_by, to: ["beta:thing"], rolls_up: true}
transitions:
  - {action: open, from: [draft], to: open, by: any}
fields:
  served_by: {kind: array, items: ref, optional: true}
  title: {kind: string}
`;

const BETA = `name: beta
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft], agent: [open, active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: thing}
transitions:
  - {action: open, from: [draft], to: open, by: any}
fields:
  title: {kind: string}
`;

const node = (packName: string | undefined, meta: Record<string, unknown>): IndexedItem => ({
  meta: meta as ItemMeta,
  pack: packName,
  sections: [],
  artifacts: [],
  checks: [],
  path: `items/${meta.id}.md`,
  blocked: false,
  paused: false,
  blocks: [],
  children: [],
  allocations: [],
  found_here: [],
  ready: false,
  turn: "agent",
});

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("runtime pack registry (TE-0324 / K-d)", () => {
  it("loads every pack the workspace names and runs validateRegistry once at load", async () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha, beta]\n");
    makePackDir(wsRoot, "alpha", ALPHA);
    makePackDir(wsRoot, "beta", BETA);

    const reg = loadWorkspacePacks(plansDir);
    expect(reg.primary).toBe("alpha");
    expect([...reg.packs.keys()]).toEqual(["alpha", "beta"]);
    expect(reg.packs.get("alpha")!.name).toBe("alpha");
    expect(reg.packs.get("beta")!.name).toBe("beta");

    // the index the daemon's store builds resolves through the same registry
    const idx = await Index.load(plansDir);
    expect(idx.pack).toBe("alpha");
    expect(idx.packNames).toEqual(["alpha", "beta"]);

    // validateRegistry ran over the whole set — a dangling pack:type ref
    // refuses the workspace at load, not when a node hits it
    const { wsRoot: ws2, plansDir: plans2 } = makeWorkspace("packs: [alpha, ghost]\n");
    makePackDir(ws2, "alpha", ALPHA);
    makePackDir(ws2, "ghost", BETA.replace("name: beta", "name: ghost"));
    // alpha's served_by targets beta:thing — beta is not in this registry
    expect(() => loadWorkspacePacks(plans2)).toThrow(/targets unknown pack 'beta'/);
    await expect(Index.load(plans2)).rejects.toThrow(/targets unknown pack 'beta'/);

    const { wsRoot: ws3, plansDir: plans3 } = makeWorkspace("packs: [alpha, beta]\n");
    makePackDir(ws3, "alpha", ALPHA.replace('to: ["beta:thing"]', 'to: ["beta:goblin"]'));
    makePackDir(ws3, "beta", BETA);
    expect(() => loadWorkspacePacks(plans3)).toThrow(/targets undeclared type 'beta:goblin'/);
  });

  it("a workspace with no pack list loads only the teamengage pack", async () => {
    const { plansDir } = makeWorkspace(); // no packs: line
    expect(workspacePackNames(plansDir)).toEqual(["teamengage"]);
    const reg = loadWorkspacePacks(plansDir);
    expect(reg.primary).toBe("teamengage");
    expect([...reg.packs.keys()]).toEqual(["teamengage"]);
    const idx = await Index.load(plansDir);
    // the default single-pack list keeps the module PACK path — no
    // registry binding, the index resolves exactly as before
    expect(idx.pack).toBeUndefined();
    expect(idx.packNames).toEqual(["teamengage"]);
  });

  it("the default keeps loading when the shipped pack's relations aim at packs the workspace never declared (TE-0329)", () => {
    // the shipped teamengage pack's `touches` relation targets
    // apps:app and shows ops's installed_on — a workspace with no
    // packs: line has no registry to check them against, so the
    // relation stays dormant instead of refusing the load
    const { plansDir } = makeWorkspace(); // no packs: line
    const reg = loadWorkspacePacks(plansDir);
    const te = reg.packs.get("teamengage")!;
    const touches = te.relations!.find((r) => r.id === "touches")!;
    expect(touches.to).toEqual(["apps:app"]);
    expect(touches.context).toEqual({
      show: ["repo", "build", "version", "installed_on"],
      on: ["brief", "claim"],
    });
  });

  it("a packs: list that names some shipped packs keeps the rest dormant — [teamengage, ops] (TE-0329)", async () => {
    // the regression the first review found: teamengage's `touches`
    // targets apps:app and ops's App edges target it too — apps is
    // resolvable but not loaded, so the refs stay dormant instead of
    // refusing the load; the registry still holds only the named packs
    const { plansDir } = makeWorkspace("packs: [teamengage, ops]\n");
    const reg = loadWorkspacePacks(plansDir);
    expect([...reg.packs.keys()]).toEqual(["teamengage", "ops"]);
    const idx = await Index.load(plansDir);
    expect(idx.pack).toBe("teamengage");
    expect(idx.packNames).toEqual(["teamengage", "ops"]);
  });

  it("a context show entry naming a relation of an unloaded pack stays dormant — [teamengage, apps] (TE-0329)", () => {
    // touches' show entry `installed_on` is an ops relation — ops is
    // resolvable but not loaded, so the show entry resolves against the
    // dormant set instead of refusing the load
    const { plansDir } = makeWorkspace("packs: [teamengage, apps]\n");
    const reg = loadWorkspacePacks(plansDir);
    expect([...reg.packs.keys()]).toEqual(["teamengage", "apps"]);
  });

  it("a ref into an unloaded pack still type-checks against its file (TE-0329)", () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha]\n");
    makePackDir(wsRoot, "alpha", ALPHA.replace('to: ["beta:thing"]', 'to: ["apps:goblin"]'));
    // apps resolves on disk but the workspace does not load it — the
    // dormant ref still fails on a type the pack does not declare
    expect(() => loadWorkspacePacks(plansDir)).toThrow(/targets undeclared type 'apps:goblin'/);
  });

  it("a name with no workspace pack file falls back to the tool's src/packs", async () => {
    const { plansDir } = makeWorkspace("packs: [teamengage, ops, apps]\n");
    const reg = loadWorkspacePacks(plansDir);
    expect([...reg.packs.keys()]).toEqual(["teamengage", "ops", "apps"]);
    expect(reg.packs.get("ops")!.name).toBe("ops");
    // a multi-pack list through Index.load binds the registry too —
    // teamengage stays the workspace's own pack
    const idx = await Index.load(plansDir);
    expect(idx.pack).toBe("teamengage");
    expect(idx.packNames).toEqual(["teamengage", "ops", "apps"]);
  });

  it("a workspace pack file wins over the tool's pack of the same name", async () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha, teamengage]\n");
    makePackDir(wsRoot, "alpha", ALPHA.replace('to: ["beta:thing"]', 'to: ["box"]'));
    // the workspace ships its own teamengage pack — its version proves precedence
    makePackDir(wsRoot, "teamengage", "name: teamengage\nversion: \"9.9.9\"\nphases: [draft, done]\nstatuses:\n  - {id: draft, phase: draft}\n  - {id: done, phase: done, terminal: true}\nturn: {human: [draft], agent: [done]}\nactors: [agent, human]\ntypes:\n  - {id: t}\ntransitions:\n  - {action: fin, from: [draft], to: done, by: any}\nfields: {}\n");
    const reg = loadWorkspacePacks(plansDir);
    expect(reg.packs.get("teamengage")!.version).toBe("9.9.9");
  });

  it("a cross-pack relation resolves at runtime against a node of the second pack", async () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha, beta]\n");
    makePackDir(wsRoot, "alpha", ALPHA);
    makePackDir(wsRoot, "beta", BETA);
    const idx = await Index.load(plansDir);

    // a beta node serving an alpha container resolves through the registry —
    // its phase is read on the beta pack and rolled up on the alpha pack
    idx.items.set(
      "BX-0001",
      node("alpha", { id: "BX-0001", type: "box", title: "b", status: "open", served_by: ["TH-0001"] }),
    );
    idx.items.set("TH-0001", node("beta", { id: "TH-0001", type: "thing", title: "t", status: "active" }));
    idx.setClaim(null); // derive
    // beta 'active' is on the in_progress phase → the alpha box rolls to its own 'active'
    expect(idx.get("BX-0001")!.rollup_state).toBe("active");

    // a node of the wrong pack or type is no serving node
    idx.items.set(
      "BX-0002",
      node("alpha", { id: "BX-0002", type: "box", title: "b2", status: "open", served_by: ["ZZ-0001"] }),
    );
    idx.items.set("ZZ-0001", node("alpha", { id: "ZZ-0001", type: "box", title: "z", status: "active" }));
    idx.setClaim(null);
    expect(idx.get("BX-0002")!.rollup_state).toBe("draft");

    // serving node done → the container shows its own done status
    idx.items.set("TH-0001", node("beta", { id: "TH-0001", type: "thing", title: "t", status: "achieved" }));
    idx.setClaim(null);
    expect(idx.get("BX-0001")!.rollup_state).toBe("achieved");
  });

  it("a malformed packs: list and a pack that resolves nowhere are load errors", async () => {
    const { plansDir } = makeWorkspace("packs: nowhere\n");
    expect(() => loadWorkspacePacks(plansDir)).toThrow(/non-empty list of pack names/);
    const { plansDir: plans2 } = makeWorkspace("packs: [ghost]\n");
    expect(() => loadWorkspacePacks(plans2)).toThrow(/pack 'ghost' not found/);
  });
});
