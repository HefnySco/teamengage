import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FakeClock } from "../clock/clock.js";
import type { IndexedItem } from "../index/index.js";
import type { ItemMeta } from "../model/item.js";
import { ObservedStore } from "../observed/observed.js";
import {
  loadPack,
  validateRegistry,
  PackError,
  type Pack,
} from "./load.js";
import { relationContextLines, type ContextEnv } from "./context.js";

/**
 * TE-0328 (K-c) — the relation context projection: a relation declaring
 * `context: {show, on}` prints one line per linked node on the named
 * surfaces. A `show` entry resolves in order — a pack field (the node's
 * stored value), an instance field of the relation (the edge's own value,
 * or the observation + freshness when `observed`), an `observed:` name,
 * then a relation id (the node's incoming edges with their instance
 * fields). validateRegistry refuses a show entry naming none of these.
 */

const roots: string[] = [];

const PACK_YAML = `name: alpha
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
  - {id: thing, keys: [name]}
transitions:
  - {action: open, from: [draft], to: open, by: any}
relations:
  # the context relation over plain refs — node fields + a relation id
  - id: touches
    field: touches
    to: [thing]
    effect: none
    context: {show: [title, path, served_by], on: [brief, claim]}
    instance_fields:
      note: {kind: string}
  # the relation touches shows — incoming edges render instance fields
  - id: served_by
    field: served_by
    to: [thing]
    effect: none
    instance_fields:
      path: {kind: string}
      weight: {kind: number}
      ver: {kind: string, observed: {max_age: 1h}}
  # an object-list relation picked by match — context on claim only
  - id: installed
    field: installed
    to: [thing]
    effect: none
    match: {kind: inst}
    context: {show: [where, ver], on: [claim]}
    instance_fields:
      kind: {kind: enum, values: [inst, link]}
      where: {kind: string}
      ver: {kind: string, observed: {max_age: 1h}}
  # a key-resolved relation — lines come from the index's resolved map
  - id: resolves_to
    field: res_keys
    to: [thing]
    effect: none
    resolve: keys
    context: {show: [title], on: [brief]}
  # no context — stored edges print nothing
  - id: watches
    field: watches
    to: [thing]
    effect: none
fields:
  title: {kind: string}
  name: {kind: string, optional: true}
  path: {kind: string, optional: true}
  touches: {kind: array, items: ref, optional: true}
  served_by: {kind: array, items: ref, optional: true}
  installed: {kind: array, items: object, optional: true}
  res_keys: {kind: array, items: string, optional: true}
  watches: {kind: array, items: ref, optional: true}
observed:
  health: {max_age: 30m}
`;

const pack: Pack = loadPackFrom(PACK_YAML);

function loadPackFrom(yaml: string): Pack {
  const dir = mkdtempSync(join(tmpdir(), "te-ctx-pack-"));
  roots.push(dir);
  const p = join(dir, "pack.yaml");
  writeFileSync(p, yaml);
  return loadPack(p, "alpha");
}

const node = (meta: Record<string, unknown>, extra?: Partial<IndexedItem>): IndexedItem => ({
  meta: meta as ItemMeta,
  pack: "alpha",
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
  ...extra,
});

function makeEnv(): { env: ContextEnv; plansDir: string; wsRoot: string } {
  const wsRoot = mkdtempSync(join(tmpdir(), "te-ctx-ws-"));
  roots.push(wsRoot);
  const plansDir = join(wsRoot, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  return {
    wsRoot,
    plansDir,
    env: {
      packs: new Map([["alpha", pack]]),
      primary: "alpha",
      plansDir,
      workspace: "ws",
      home: wsRoot,
      machine: "desk",
    },
  };
}

const items = (...list: IndexedItem[]) => new Map(list.map((i) => [i.meta.id, i]));

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("relation context projection (TE-0328 / K-c)", () => {
  it("prints one line per linked node with the show fields — brief and claim", () => {
    const { env } = makeEnv();
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001", "TH-0002"] });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active", path: "src/a.ts" });
    const t2 = node({ id: "TH-0002", type: "thing", title: "second", status: "active" });
    const index = items(a, t1, t2);

    expect(relationContextLines(env, index, a, "brief")).toEqual([
      'touches TH-0001 title="first" path="src/a.ts"',
      'touches TH-0002 title="second"',
    ]);
    // touches declares on: [brief, claim] — claim prints the same lines
    expect(relationContextLines(env, index, a, "claim")).toEqual([
      'touches TH-0001 title="first" path="src/a.ts"',
      'touches TH-0002 title="second"',
    ]);
  });

  it("a relation-id show entry renders the node's incoming edges with their instance fields", () => {
    const { env, plansDir, wsRoot } = makeEnv();
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001", "TH-0002"] });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active" });
    const t2 = node({ id: "TH-0002", type: "thing", title: "second", status: "active" });
    // SRV-0001 serves TH-0001 through served_by — its edge object carries
    // the stored instance fields, `ver` lands in the observed store
    const srv = node({
      id: "SRV-0001",
      type: "thing",
      title: "server",
      status: "active",
      served_by: [{ to: "TH-0001", path: "/opt/app", weight: 2 }],
    });
    const index = items(a, t1, t2, srv);

    // no observation yet — the observed instance field reports unknown
    expect(relationContextLines(env, index, a, "brief")[0]).toBe(
      'touches TH-0001 title="first" served_by=SRV-0001(path="/opt/app", weight=2, ver=? unknown)',
    );
    // a node with no incoming edges skips the entry entirely
    expect(relationContextLines(env, index, a, "brief")[1]).toBe(
      'touches TH-0002 title="second"',
    );

    // the writer machine's synced edge observation is found by the
    // source node's id — freshness comes from the declared max_age
    new ObservedStore({ pack, workspace: "ws", plansDir, home: wsRoot, machine: "SRV-0001" })
      .putEdge("served_by", "ver", "TH-0001", "1.2.3");
    expect(relationContextLines(env, index, a, "brief")[0]).toBe(
      'touches TH-0001 title="first" served_by=SRV-0001(path="/opt/app", weight=2, ver="1.2.3" fresh)',
    );
  });

  it("an object-list match relation shows only its own edges, instance fields read stored and observed values", () => {
    const { env, plansDir, wsRoot } = makeEnv();
    const a = node({
      id: "AL-0001",
      type: "thing",
      title: "src",
      status: "open",
      installed: [
        { kind: "inst", to: "TH-0001", where: "/opt/a" },
        { kind: "link", to: "TH-0002", where: "/opt/b" },
      ],
    });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active" });
    const t2 = node({ id: "TH-0002", type: "thing", title: "second", status: "active" });
    const index = items(a, t1, t2);

    // on: [claim] — the brief surface prints nothing for this relation
    expect(relationContextLines(env, index, a, "brief")).toEqual([]);
    // the link edge does not match `kind: inst` — only TH-0001 prints
    expect(relationContextLines(env, index, a, "claim")).toEqual([
      'installed TH-0001 where="/opt/a" ver=? unknown',
    ]);

    // a synced edge observation under this machine's writer key
    new ObservedStore({ pack, workspace: "ws", plansDir, home: wsRoot, machine: "desk" })
      .putEdge("installed", "ver", "TH-0001", "9.9");
    expect(relationContextLines(env, index, a, "claim")).toEqual([
      'installed TH-0001 where="/opt/a" ver="9.9" fresh',
    ]);
  });

  it("a resolve relation prints the index's resolved nodes, an unresolved candidate its own key", () => {
    const { env } = makeEnv();
    const a = node(
      { id: "AL-0001", type: "thing", title: "src", status: "open", res_keys: ["k-one", "k-none"] },
      {
        resolved: {
          resolves_to: [
            { key: "k-one", nodes: ["TH-0001"] },
            { key: "k-none", nodes: [] },
          ],
        },
      },
    );
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active" });
    expect(relationContextLines(env, items(a, t1), a, "brief")).toEqual([
      'resolves_to TH-0001 title="first"',
      "resolves_to k-none",
    ]);
  });

  it("dangling and foreign refs still print a line — with no node there are no fields", () => {
    const { env } = makeEnv();
    const a = node({
      id: "AL-0001",
      type: "thing",
      title: "src",
      status: "open",
      touches: ["TH-9999", "other:WS-0001"],
    });
    expect(relationContextLines(env, items(a), a, "brief")).toEqual([
      "touches TH-9999",
      "touches other:WS-0001",
    ]);
  });

  it("a relation with no context prints nothing, and a node id on another pack is ignored", () => {
    const { env } = makeEnv();
    const a = node({
      id: "AL-0001",
      type: "thing",
      title: "src",
      status: "open",
      watches: ["TH-0001"],
    });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active" });
    expect(relationContextLines(env, items(a, t1), a, "brief")).toEqual([]);
    // the same edges on a node of a pack the registry does not carry → nothing
    expect(relationContextLines(env, items(a), { ...a, pack: "ghost" }, "brief")).toEqual([]);
  });

  it("an observed instance field with history renders the bounded series — the last values with their times (TE-0399 / G3)", () => {
    const { env, plansDir, wsRoot } = makeEnv();
    const clock = new FakeClock("2026-11-29T10:00:00Z");
    env.clock = clock;
    const p = loadPackFrom(
      PACK_YAML.replace(
        "ver: {kind: string, observed: {max_age: 1h}}",
        "ver: {kind: string, observed: {max_age: 1h, history: {keep: 3}}}",
      ),
    );
    env.packs.set("alpha", p);
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001"] });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active" });
    const srv = node({
      id: "SRV-0001",
      type: "thing",
      title: "server",
      status: "active",
      served_by: [{ to: "TH-0001", path: "/opt/app", weight: 2 }],
    });
    const index = items(a, t1, srv);

    const store = new ObservedStore({
      pack: p,
      workspace: "ws",
      plansDir,
      home: wsRoot,
      machine: "SRV-0001",
      clock,
    });
    store.putEdge("served_by", "ver", "TH-0001", "1.2.1", "probe");
    clock.advance(60_000);
    store.putEdge("served_by", "ver", "TH-0001", "1.2.2", "probe");
    clock.advance(60_000);
    store.putEdge("served_by", "ver", "TH-0001", "1.2.3", "probe");
    // the latest sighting renders as before; the series trails it —
    // keep: 3 dropped the first sighting's slot for the fourth write
    store.putEdge("served_by", "ver", "TH-0001", "1.2.4", "probe");
    expect(relationContextLines(env, index, a, "brief")[0]).toBe(
      'touches TH-0001 title="first" served_by=SRV-0001(path="/opt/app", weight=2, ver="1.2.4" fresh history=["1.2.3"@2026-11-29T10:02:00.000Z, "1.2.2"@2026-11-29T10:01:00.000Z])',
    );
  });

  it("a repo_dir field renders the machine-local checkout dir beside the repo name (TE-0414)", () => {
    const { env } = makeEnv();
    const p = loadPackFrom(
      PACK_YAML.replace(
        "context: {show: [title, path, served_by], on: [brief, claim]}",
        "context: {show: [title, repo], on: [brief, claim]}",
      ).replace(
        "path: {kind: string, optional: true}",
        "path: {kind: string, optional: true}\n  repo: {kind: string, optional: true, repo_dir: true}",
      ),
    );
    env.packs.set("alpha", p);
    env.repoDirs = new Map([["myrepo", "/opt/checkout"]]);
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001", "TH-0002", "TH-0003"] });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active", repo: "myrepo" });
    // a name the repo dirs do not know keeps the bare value
    const t2 = node({ id: "TH-0002", type: "thing", title: "second", status: "active", repo: "ghost" });
    // no repo stored — the entry prints nothing
    const t3 = node({ id: "TH-0003", type: "thing", title: "third", status: "active" });
    const index = items(a, t1, t2, t3);

    expect(relationContextLines(env, index, a, "claim")).toEqual([
      'touches TH-0001 title="first" repo="myrepo" path="/opt/checkout"',
      'touches TH-0002 title="second" repo="ghost"',
      'touches TH-0003 title="third"',
    ]);
  });

  it("an observed `?` drops when the node carries the same-named field — the value shows once (TE-0414)", () => {
    const { env } = makeEnv();
    const p = loadPackFrom(
      PACK_YAML.replace(
        "context: {show: [title, path, served_by], on: [brief, claim]}",
        "context: {show: [title, ver, served_by], on: [brief]}",
      ).replace(
        "path: {kind: string, optional: true}",
        "path: {kind: string, optional: true}\n  ver: {kind: string, optional: true}",
      ),
    );
    env.packs.set("alpha", p);
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001", "TH-0002"] });
    // TH-0001 stores ver — the observed mark on its incoming edge stays silent
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active", ver: "1.0" });
    // TH-0002 stores nothing — the `?` still reports the missing sighting
    const t2 = node({ id: "TH-0002", type: "thing", title: "second", status: "active" });
    const srv = node({
      id: "SRV-0001",
      type: "thing",
      title: "server",
      status: "active",
      served_by: [
        { to: "TH-0001", path: "/opt/app" },
        { to: "TH-0002", path: "/opt/b" },
      ],
    });
    expect(relationContextLines(env, items(a, t1, t2, srv), a, "brief")).toEqual([
      'touches TH-0001 title="first" ver="1.0" served_by=SRV-0001(path="/opt/app")',
      'touches TH-0002 title="second" served_by=SRV-0001(path="/opt/b", ver=? unknown)',
    ]);
  });

  it("a dotted show entry walks an object field — de.unit_id reads the nested value (TE-0657)", () => {
    const { env } = makeEnv();
    const p = loadPackFrom(
      PACK_YAML.replace(
        "context: {show: [title, path, served_by], on: [brief, claim]}",
        "context: {show: [title, de.unit_id, companion], on: [brief]}",
      ).replace(
        "path: {kind: string, optional: true}",
        "path: {kind: string, optional: true}\n  de: {kind: object, optional: true}\n  companion: {kind: ref, optional: true}",
      ),
    );
    env.packs.set("alpha", p);
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001", "TH-0002"] });
    const t1 = node({
      id: "TH-0001",
      type: "thing",
      title: "first",
      status: "active",
      de: { unit_id: "drone_cairo" },
      companion: "cloud",
    });
    // no de object — the dotted entries print nothing for this node
    const t2 = node({ id: "TH-0002", type: "thing", title: "second", status: "active" });
    expect(relationContextLines(env, items(a, t1, t2), a, "brief")).toEqual([
      'touches TH-0001 title="first" de.unit_id="drone_cairo" companion="cloud"',
      'touches TH-0002 title="second"',
    ]);
  });

  it("an observed: show entry reads the node's own observation keyed by id", () => {
    const { env, plansDir, wsRoot } = makeEnv();
    const p = loadPackFrom(
      PACK_YAML.replace(
        "context: {show: [title, path, served_by], on: [brief, claim]}",
        "context: {show: [title, health], on: [brief]}",
      ),
    );
    env.packs.set("alpha", p);
    const a = node({ id: "AL-0001", type: "thing", title: "src", status: "open", touches: ["TH-0001"] });
    const t1 = node({ id: "TH-0001", type: "thing", title: "first", status: "active" });
    expect(relationContextLines(env, items(a, t1), a, "brief")).toEqual([
      'touches TH-0001 title="first" health=? unknown',
    ]);
    new ObservedStore({ pack: p, workspace: "ws", plansDir, home: wsRoot, machine: "desk" })
      .put("health", "TH-0001", "ok");
    expect(relationContextLines(env, items(a, t1), a, "brief")).toEqual([
      'touches TH-0001 title="first" health="ok" fresh',
    ]);
  });
});

describe("context show validation (TE-0328 / K-c)", () => {
  const registry = (yaml: string) => {
    const p = loadPackFrom(yaml);
    return () => validateRegistry([p]);
  };

  it("a show entry naming nothing the registry knows is a PackError", () => {
    expect(
      registry(
        PACK_YAML.replace(
          "context: {show: [title, path, served_by], on: [brief, claim]}",
          "context: {show: [title, goblin], on: [brief]}",
        ),
      ),
    ).toThrow(PackError);
    expect(
      registry(
        PACK_YAML.replace(
          "context: {show: [title, path, served_by], on: [brief, claim]}",
          "context: {show: [title, goblin], on: [brief]}",
        ),
      ),
    ).toThrow(/context shows 'goblin'/);
  });

  it("every declared kind resolves — field, instance field, observed name, relation id", () => {
    const p = loadPackFrom(
      PACK_YAML.replace(
        "context: {show: [title, path, served_by], on: [brief, claim]}",
        "context: {show: [title, path, note, health, served_by, installed], on: [brief]}",
      ),
    );
    expect(() => validateRegistry([p])).not.toThrow();
  });

  it("a dotted show entry on a non-object field is a PackError (TE-0657)", () => {
    expect(
      registry(
        PACK_YAML.replace(
          "context: {show: [title, path, served_by], on: [brief, claim]}",
          "context: {show: [title, path.x], on: [brief]}",
        ),
      ),
    ).toThrow(/context shows 'path.x'/);
  });

  it("a relation id in another loaded pack resolves", () => {
    const beta = loadPackFrom(`name: beta
version: "0.1.0"
phases: [draft, done]
statuses:
  - {id: draft, phase: draft}
  - {id: done, phase: done, terminal: true}
turn: {human: [draft], agent: [done]}
actors: [agent, human]
types:
  - {id: thing}
transitions:
  - {action: fin, from: [draft], to: done, by: any}
relations:
  - {id: serves, field: serves, to: [thing], effect: none}
fields:
  title: {kind: string}
  serves: {kind: array, items: ref, optional: true}
`);
    const alpha = loadPackFrom(
      PACK_YAML.replace(
        "context: {show: [title, path, served_by], on: [brief, claim]}",
        "context: {show: [title, serves], on: [brief]}",
      ),
    );
    expect(() => validateRegistry([alpha, beta])).not.toThrow();
    // …but a registry without beta refuses it
    expect(() => validateRegistry([alpha])).toThrow(/context shows 'serves'/);
  });
});
