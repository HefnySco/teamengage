import { describe, it, expect } from "vitest";
import { validatePack, validateRegistry, PackError, type Pack } from "./load.js";
import { resolveStrings, keyValues } from "../model/refs.js";
import type { ItemMeta } from "../model/item.js";
import { Index, type IndexedItem } from "../index/index.js";
import { validate } from "../validate/validate.js";

/**
 * TE-0327 / K-b — key-resolved refs: a type's `keys` name the fields
 * whose values identify a node; a relation's `resolve` turns a stored
 * string into a node ref at index time. The stored value never changes;
 * no match or several matches is a `te validate` finding.
 *
 * The proof fixtures model KERNEL.md 'The App layer': a mini apps pack
 * whose `app` type answers to id/repo/aliases, and a mini work pack whose
 * task carries the three resolve shapes — `extract` (a Touches prefix),
 * `keys` (a plain app string like targets.app) and `member` (an
 * installed_on-style object list).
 */

const APPS_RAW = {
  name: "apps",
  version: "0.1.0",
  phases: ["draft", "ready", "closed"],
  statuses: [
    { id: "proposed", phase: "draft" },
    { id: "active", phase: "ready" },
    { id: "superseded", phase: "closed", terminal: true, closed_as: "archived" },
  ],
  turn: { human: ["proposed"], agent: ["active", "superseded"] },
  actors: ["agent", "human", "daemon"],
  types: [
    {
      id: "app",
      claimable: false,
      keys: ["id", "repo", "aliases"],
      statuses: ["active"],
      initial: "active",
      fields: ["id", "title", "status", "kind", "repo", "aliases"],
      required: ["id", "title", "kind"],
    },
    {
      id: "slot",
      claimable: false,
      keys: ["id"],
      statuses: ["active"],
      initial: "active",
      fields: ["id", "title", "status"],
      required: ["id"],
    },
  ],
  transitions: [{ action: "activate", from: ["proposed"], to: "active", by: "human" }],
  fields: {
    id: { kind: "string" },
    title: { kind: "string", optional: true },
    status: { kind: "enum", values_ref: "statuses", default: "proposed" },
    kind: { kind: "enum", values: ["module", "server", "tool", "script", "common_lib"] },
    repo: { kind: "string", optional: true },
    aliases: { kind: "array", items: "string", optional: true },
  },
};

const WORK_RAW = {
  name: "work",
  version: "0.1.0",
  phases: ["draft", "ready", "in_progress", "done", "closed"],
  statuses: [
    { id: "draft", phase: "draft" },
    { id: "open", phase: "ready" },
    { id: "active", phase: "in_progress" },
    { id: "done", phase: "done", terminal: true },
    { id: "dropped", phase: "closed", terminal: true, closed_as: "dropped" },
  ],
  turn: { human: ["draft"], agent: ["open", "active", "done", "dropped"] },
  actors: ["agent", "human", "daemon"],
  types: [{ id: "task" }],
  relations: [
    {
      id: "touches",
      field: "touches",
      to: ["apps:app"],
      effect: "none",
      resolve: { extract: { before: ":" } },
    },
    {
      id: "target_app",
      field: "app",
      to: ["apps:app"],
      effect: "none",
      resolve: "keys",
    },
    {
      id: "installed_on",
      field: "apps",
      to: ["apps:app"],
      effect: "none",
      resolve: { member: "name" },
    },
  ],
  transitions: [{ action: "start", from: ["open"], to: "active", by: "agent" }],
  fields: {
    id: { kind: "string" },
    title: { kind: "string" },
    status: { kind: "enum", values_ref: "statuses", default: "draft" },
    touches: { kind: "array", items: "string", optional: true },
    app: { kind: "string", optional: true },
    apps: { kind: "array", items: "object", optional: true },
  },
};

const appsPack: Pack = validatePack(APPS_RAW, "apps/pack.yaml");
const workPack: Pack = validatePack(WORK_RAW, "work/pack.yaml");
const REGISTRY = validateRegistry([appsPack, workPack]);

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

const app = (id: string, extra: Record<string, unknown> = {}): IndexedItem =>
  node("apps", {
    id,
    type: "app",
    title: id,
    status: "active",
    kind: "module",
    depends_on: [],
    relates: [],
    targets: [],
    domains: [],
    ...extra,
  });

const task = (id: string, extra: Record<string, unknown> = {}): IndexedItem =>
  node("work", {
    id,
    type: "task",
    title: id,
    status: "open",
    depends_on: [],
    relates: [],
    targets: [],
    domains: [],
    ...extra,
  });

function indexWith(...nodes: IndexedItem[]): Index {
  const idx = new Index("<no-plans>", undefined, "work", REGISTRY);
  for (const n of nodes) idx.items.set(n.meta.id, n);
  idx.setClaim(null); // run derive
  return idx;
}

describe("key-resolved refs (TE-0327 / K-b)", () => {
  it("a Touches entry 'droneengage_mavlink: src/**' resolves on the extracted prefix to the app whose repo key matches", () => {
    const idx = indexWith(
      app("APP-0001", { repo: "droneengage_mavlink" }),
      task("TK-0001", { touches: ["droneengage_mavlink: src/**", "other_repo: lib/**"] }),
    );
    expect(idx.get("TK-0001")!.resolved!.touches).toEqual([
      { key: "droneengage_mavlink", nodes: ["APP-0001"], path: "src/**" },
      { key: "other_repo", nodes: [], path: "lib/**" },
    ]);
    // the stored string is never rewritten
    expect((idx.get("TK-0001")!.meta as unknown as Record<string, unknown>).touches).toEqual([
      "droneengage_mavlink: src/**",
      "other_repo: lib/**",
    ]);
  });

  it("an alias key resolves, and the match ignores case", () => {
    const idx = indexWith(
      app("APP-0001", { repo: "droneengage_mavlink", aliases: ["de_mavlink", "mavlink"] }),
      task("TK-0001", { app: "De_Mavlink" }), // 'de_mavlink' alias, other case
      task("TK-0002", { app: "DroneEngage_MAVLINK" }), // the repo key, other case
      task("TK-0003", { app: "APP-0001" }), // the id key, as stored
    );
    expect(idx.get("TK-0001")!.resolved!.target_app).toEqual([
      { key: "De_Mavlink", nodes: ["APP-0001"] },
    ]);
    expect(idx.get("TK-0002")!.resolved!.target_app).toEqual([
      { key: "DroneEngage_MAVLINK", nodes: ["APP-0001"] },
    ]);
    expect(idx.get("TK-0003")!.resolved!.target_app).toEqual([
      { key: "APP-0001", nodes: ["APP-0001"] },
    ]);
  });

  it("member picks the string out of an object-list entry", () => {
    const idx = indexWith(
      app("APP-0001", { repo: "droneengage_mavlink" }),
      task("TK-0001", {
        apps: [
          { name: "droneengage_mavlink", port: 8000, path: "/opt/de_mavlink" },
          { name: "missing_app", port: 9000 },
        ],
      }),
    );
    expect(idx.get("TK-0001")!.resolved!.installed_on).toEqual([
      { key: "droneengage_mavlink", nodes: ["APP-0001"] },
      { key: "missing_app", nodes: [] },
    ]);
  });

  it("an object-list entry with no match names the alias fix in the finding", () => {
    const idx = indexWith(
      app("APP-0001", { repo: "droneengage_mavlink" }),
      task("MC-0001", { apps: [{ name: "missing_app", path: "/opt/missing" }] }),
    );
    const finding = validate(idx).find((f) => f.kind === "unresolved_ref");
    expect(finding).toMatchObject({
      severity: "warning",
      item: "MC-0001",
      fix: "add 'missing_app' to the aliases of the right app node",
    });
    expect(finding!.message).toContain("add 'missing_app' to the aliases of the right app node");
  });

  it("a string with no match is a warning finding; two matches is an error; the stored value stays", () => {
    const idx = indexWith(
      app("APP-0001", { repo: "shared_repo" }),
      app("APP-0002", { repo: "other_repo", aliases: ["shared_repo"] }), // same name twice
      task("TK-0001", { app: "no_such_app" }),
      task("TK-0002", { app: "shared_repo" }),
      task("TK-0003", { touches: ["bare/path/**"] }), // no delimiter — no candidate, no finding
    );
    const findings = validate(idx).filter((f) => f.kind === "unresolved_ref");
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({ severity: "warning", item: "TK-0001" });
    expect(findings[0].message).toContain("'no_such_app' resolves to no node");
    expect(findings[1]).toMatchObject({ severity: "error", item: "TK-0002" });
    expect(findings[1].message).toContain("'shared_repo' resolves to 2 nodes (APP-0001, APP-0002)");
    // a bare path under an extract relation yields no candidate and no finding
    expect(idx.get("TK-0003")!.resolved).toBeUndefined();
    // the stored strings never changed
    expect((idx.get("TK-0002")!.meta as unknown as Record<string, unknown>).app).toBe(
      "shared_repo",
    );
  });

  it("an overwritten non-claimable document node still resolves by alias across a type collision", () => {
    const appNode = app("NODE-0001", { repo: "box", aliases: ["mhefnydt"] });
    const slotNode = node("apps", {
      id: "NODE-0001",
      type: "slot",
      title: "deployment slot",
      status: "active",
      depends_on: [],
      relates: [],
      targets: [],
      domains: [],
    });
    const idx = indexWith(slotNode, task("TK-0001", { app: "mhefnyDT" }));
    (idx as unknown as { recordNodeCollision: (a: IndexedItem, b: Record<string, unknown>, c: Pack) => void }).recordNodeCollision(
      appNode,
      slotNode.meta as unknown as Record<string, unknown>,
      appsPack,
    );
    idx.setClaim(null); // derive again after the collision
    expect(idx.duplicates).toEqual([]);
    expect(idx.get("TK-0001")!.resolved!.target_app).toEqual([
      { key: "mhefnyDT", nodes: ["NODE-0001"] },
    ]);
  });

  it("resolveStrings reads member/extract shapes; keyValues collects every key field", () => {
    const rels = workPack.relations!;
    const meta = {
      touches: ["a:b/**", "nocolon", " sp: x/** "],
      app: "plain_app",
      apps: [{ name: "obj_app" }, "bare_string", { port: 1 }],
    } as unknown as ItemMeta;
    expect(
      resolveStrings(
        meta,
        rels.find((r) => r.id === "touches")!,
      ),
    ).toEqual(["a", "sp"]);
    expect(
      resolveStrings(
        meta,
        rels.find((r) => r.id === "target_app")!,
      ),
    ).toEqual(["plain_app"]);
    expect(
      resolveStrings(
        meta,
        rels.find((r) => r.id === "installed_on")!,
      ),
    ).toEqual(["obj_app"]);
    const appMeta = {
      id: "APP-0001",
      type: "app",
      repo: "r1",
      aliases: ["a1", 7, "a2"],
      status: "active",
      kind: "module",
      title: "t",
    } as unknown as ItemMeta;
    expect(keyValues(appsPack, appMeta).sort()).toEqual(["APP-0001", "a1", "a2", "r1"]);
  });
});

describe("key-resolved refs — pack validation (TE-0327 / K-b)", () => {
  it("refuses a type key outside the pack fields map or the type's field set", () => {
    const notInMap = {
      ...APPS_RAW,
      types: [{ ...APPS_RAW.types[0], keys: ["id", "nowhere"] }],
    };
    expect(() => validatePack(notInMap, "apps/pack.yaml")).toThrow(
      /key 'nowhere' is not in the pack fields map/,
    );
    // 'status' is a pack field and sits in the type's set — a legal key
    const inside = {
      ...APPS_RAW,
      types: [{ ...APPS_RAW.types[0], keys: ["id", "title", "kind", "repo", "aliases", "status"] }],
    };
    expect(() => validatePack(inside, "apps/pack.yaml")).not.toThrow();
    const outside = {
      ...APPS_RAW,
      fields: { ...APPS_RAW.fields, extra: { kind: "string", optional: true } },
      types: [{ ...APPS_RAW.types[0], keys: ["id", "extra"] }],
    };
    expect(() => validatePack(outside, "apps/pack.yaml")).toThrow(
      /key 'extra' is outside its declared field set/,
    );
  });

  it("refuses a resolve relation on a non-string field or a member off an object list", () => {
    const onInt = {
      ...WORK_RAW,
      fields: { ...WORK_RAW.fields, app: { kind: "int", optional: true } },
    };
    expect(() => validatePack(onInt, "work/pack.yaml")).toThrow(
      /'target_app' declares resolve on field 'app' — not string-carrying/,
    );
    const memberOnString = {
      ...WORK_RAW,
      relations: WORK_RAW.relations.map((r) =>
        r.id === "target_app" ? { ...r, resolve: { member: "name" } } : r,
      ),
    };
    expect(() => validatePack(memberOnString, "work/pack.yaml")).toThrow(
      /resolves member 'name' but field 'app' is not an object list/,
    );
  });

  it("refuses a resolve relation targeting a type with no keys — bare and pack:type", () => {
    const keyless = {
      ...WORK_RAW,
      types: [...WORK_RAW.types, { id: "note" }],
      relations: [{ ...WORK_RAW.relations[1], to: ["note"] }],
    };
    expect(() => validatePack(keyless, "work/pack.yaml")).toThrow(
      /'target_app' resolves against type 'note' which declares no keys/,
    );
    const keylessPack = validatePack(
      { ...APPS_RAW, types: [{ ...APPS_RAW.types[0], keys: undefined }] },
      "apps/pack.yaml",
    );
    const crossRef = validatePack(WORK_RAW, "work/pack.yaml");
    expect(() => validateRegistry([keylessPack, crossRef])).toThrow(
      /relation 'touches' resolves against 'apps:app' which declares no keys/,
    );
    void PackError;
  });
});
