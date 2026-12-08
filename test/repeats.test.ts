import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";

/**
 * TE-0648 — `repeats`: a type declaring `repeats {field, move, memory}`
 * spawns one fresh node when the node lands on a terminal done status
 * while the field carries a cadence. The fixture is the Focus demo
 * workspace — the pack is the workspace's only pack (and the process's
 * module pack, via TEAMENGAGE_HOME set before the first import), and the
 * source items are the `captures/*.item.md` document nodes.
 */

const here = dirname(fileURLToPath(import.meta.url));
const demoFocus = join(here, "..", "demos", "focus");
const T0 = "2026-12-08T00:00:00.000Z";

const home = mkdtempSync(join(tmpdir(), "te-repeats-"));
const wsRoot = join(home, "focus-ws");
cpSync(demoFocus, wsRoot, { recursive: true });

function captureDoc(overrides: Record<string, unknown>): string {
  const fm = {
    id: "ITM-0099",
    type: "item",
    version: 1,
    title: "weekly review",
    status: "done",
    created: "2026-12-01T08:00:00.000Z",
    updated: "2026-12-08T08:00:00.000Z",
    domains: ["focus"],
    ...overrides,
  };
  return `---\n${YAML.stringify(fm)}---\n\nThe repeating capture.\n`;
}

// the finished repeating item — the sweep owes it one successor
writeFileSync(
  join(wsRoot, "captures", "ITM-0099.item.md"),
  captureDoc({
    priority: "soon",
    role: "analyst",
    context: "desk",
    start_on: "2026-12-01T08:00:00.000Z",
    due: "2026-12-02T08:00:00.000Z",
    repeat: "1d",
  }),
);
// a dropped repeating item — a drop never repeats
writeFileSync(
  join(wsRoot, "captures", "ITM-0098.item.md"),
  captureDoc({ id: "ITM-0098", title: "dropped habit", status: "dropped", repeat: "1d" }),
);
// a done item with no cadence — nothing to repeat
writeFileSync(
  join(wsRoot, "captures", "ITM-0097.item.md"),
  captureDoc({ id: "ITM-0097", title: "one-off done" }),
);
execFileSync("git", ["init", "-b", "main"], { cwd: wsRoot });
execFileSync("git", ["config", "user.email", "t@t"], { cwd: wsRoot });
execFileSync("git", ["config", "user.name", "t"], { cwd: wsRoot });
execFileSync("git", ["add", "-A"], { cwd: wsRoot });
execFileSync("git", ["commit", "-m", "init"], { cwd: wsRoot });
mkdirSync(join(home, ".teamengage"), { recursive: true });
writeFileSync(
  join(home, ".teamengage", "workspaces.yaml"),
  YAML.stringify({ workspaces: { demo_focus: { root: wsRoot } } }),
);
const ENV_HOME = process.env.TEAMENGAGE_HOME;
process.env.TEAMENGAGE_HOME = home;

interface IndexedLike {
  meta: Record<string, unknown> & {
    id: string;
    type: string;
    title: string;
    status: string;
    version: number;
    repeat?: string;
    context?: string;
    priority?: string;
    start_on?: string;
    due?: string;
    repeated_at?: string;
    relates?: string[];
  };
}
let store: { close?: () => Promise<void> };
let ops: {
  autoRepeats: (now?: number) => Promise<string[]>;
  index: { get: (id: string) => IndexedLike | undefined; items: Map<string, IndexedLike> };
};

beforeAll(async () => {
  const { resolveWorkspace } = await import("../src/core/config/config.js");
  const { PlansStore } = await import("../src/daemon/store/store.js");
  const { FakeClock } = await import("../src/core/clock/clock.js");
  const { SessionRegistry } = await import("../src/daemon/sessions/sessions.js");
  const { WorkspaceOps } = await import("../src/daemon/api/ops.js");
  const { EventBus } = await import("../src/daemon/api/events.js");

  const ws = resolveWorkspace(wsRoot, { home });
  const fakeClock = new FakeClock(T0);
  const st = new PlansStore(ws, "test", fakeClock);
  await st.init();
  const wsr = { ws, store: st } as never;
  const sessions = new SessionRegistry("test", undefined, fakeClock);
  ops = new WorkspaceOps(wsr, sessions, new EventBus() as never, home, fakeClock) as never;
  store = st;
}, 30_000);

afterAll(async () => {
  await store.close?.();
  rmSync(home, { recursive: true, force: true });
  if (ENV_HOME === undefined) delete process.env.TEAMENGAGE_HOME;
  else process.env.TEAMENGAGE_HOME = ENV_HOME;
});

describe("the repeats probe — dueRepeat (TE-0648)", () => {
  const metaOf = async (overrides: Record<string, unknown> = {}) => {
    const { ItemMeta } = await import("../src/core/model/item.js");
    return ItemMeta.parse({
      id: "X-1",
      type: "item",
      title: "t",
      status: "done",
      repeat: "1d",
      start_on: "2026-12-01T00:00:00.000Z",
      due: "2026-12-02T00:00:00.000Z",
      context: "desk",
      remembered: ["NOT-1"],
      depends_on: ["X-0"],
      ...overrides,
    });
  };

  it("a done item with a cadence owes a repeat — fields copy, move dates shift", async () => {
    const { dueRepeat } = await import("../src/core/state/machine.js");
    const { loadPack } = await import("../src/core/pack/load.js");
    const pack = loadPack(join(demoFocus, "packs", "focus", "pack.yaml"));
    const due = dueRepeat(await metaOf(), { now: T0 }, pack);
    expect(due).toBeDefined();
    expect(due!.cadenceField).toBe("repeat");
    expect(due!.memoryField).toBe("repeated_at");
    // pack fields carry verbatim — relation fields and move/memory do not
    expect(due!.fields.context).toBe("desk");
    expect(due!.fields.repeat).toBe("1d");
    expect(due!.fields.start_on).toBe("2026-12-02T00:00:00.000Z");
    expect(due!.fields.due).toBe("2026-12-03T00:00:00.000Z");
    expect(due!.fields.repeated_at).toBeUndefined();
    expect(due!.fields.remembered).toBeUndefined();
    expect(due!.fields.depends_on).toBeUndefined();
  });

  it("a cadence in weeks or months shifts whole calendar units", async () => {
    const { dueRepeat, parseCadence } = await import("../src/core/state/machine.js");
    const { loadPack } = await import("../src/core/pack/load.js");
    const pack = loadPack(join(demoFocus, "packs", "focus", "pack.yaml"));
    const weekly = dueRepeat(await metaOf({ repeat: "2w" }), { now: T0 }, pack);
    expect(weekly!.fields.start_on).toBe("2026-12-15T00:00:00.000Z");
    const monthly = dueRepeat(
      await metaOf({ repeat: "1m", start_on: "2026-01-31T00:00:00.000Z" }),
      { now: T0 },
      pack,
    );
    // Jan 31 + one month clamps to Feb's last day
    expect(monthly!.fields.start_on).toBe("2026-02-28T00:00:00.000Z");
    expect(parseCadence("24h")).toBeUndefined();
    expect(parseCadence("every day")).toBeUndefined();
  });

  it("no repeat: not terminal, dropped, no cadence, bad cadence, or already witnessed", async () => {
    const { dueRepeat } = await import("../src/core/state/machine.js");
    const { loadPack } = await import("../src/core/pack/load.js");
    const pack = loadPack(join(demoFocus, "packs", "focus", "pack.yaml"));
    expect(dueRepeat(await metaOf({ status: "ready" }), { now: T0 }, pack)).toBeUndefined();
    expect(dueRepeat(await metaOf({ status: "dropped" }), { now: T0 }, pack)).toBeUndefined();
    expect(dueRepeat(await metaOf({ repeat: undefined }), { now: T0 }, pack)).toBeUndefined();
    expect(dueRepeat(await metaOf({ repeat: "sometimes" }), { now: T0 }, pack)).toBeUndefined();
    expect(
      dueRepeat(await metaOf({ repeated_at: "2026-12-08T00:00:00.000Z" }), { now: T0 }, pack),
    ).toBeUndefined();
  });
});

describe("the repeats sweep — autoRepeats (TE-0648)", () => {
  it("a done repeating item spawns exactly one successor, then the witness holds", async () => {
    const first = await ops.autoRepeats();
    expect(first).toHaveLength(1);
    const id = first[0];
    const spawned = ops.index.get(id)!;
    expect(spawned.meta.type).toBe("item");
    expect(spawned.meta.title).toBe("weekly review");
    expect(spawned.meta.status).toBe("draft"); // a fresh occurrence lands in the inbox
    expect(spawned.meta.repeat).toBe("1d");
    expect(spawned.meta.context).toBe("desk");
    expect(spawned.meta.priority).toBe("soon");
    expect(spawned.meta.start_on).toBe("2026-12-02T08:00:00.000Z");
    expect(spawned.meta.due).toBe("2026-12-03T08:00:00.000Z");
    expect(spawned.meta.repeated_at).toBeUndefined();
    expect(spawned.meta.relates).toContain("ITM-0099");
    // the source carries the witness — a second sweep spawns nothing
    expect(ops.index.get("ITM-0099")!.meta.repeated_at).toBeDefined();
    expect(await ops.autoRepeats()).toEqual([]);
    // the dropped and the cadence-free items never spawned
    const items = [...ops.index.items.values()].filter((i) => i.meta.type === "item");
    expect(items.filter((i) => i.meta.id.startsWith("FS-")).length).toBe(1);
  });

  it("a spawned successor repeats in turn when it finishes — the chain continues", async () => {
    // the first sweep already ran in the test above — the new item is
    // draft; walk it to done through the human's own moves, then sweep
    const fs = [...ops.index.items.values()].find(
      (i) => i.meta.type === "item" && i.meta.id.startsWith("FS-"),
    )!;
    const human = { kind: "human", session: "human", machine: "test" };
    const st = store as unknown as {
      perform: (id: string, v: number, actor: unknown, a: { type: string }) => Promise<unknown>;
    };
    for (const type of ["approve_plan", "complete"]) {
      const cur = ops.index.get(fs.meta.id)!;
      await st.perform(fs.meta.id, cur.meta.version, human, { type });
    }
    const second = await ops.autoRepeats();
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(fs.meta.id);
    const next = ops.index.get(second[0])!;
    // one more cadence forward
    expect(next.meta.start_on).toBe("2026-12-03T08:00:00.000Z");
    expect(next.meta.due).toBe("2026-12-04T08:00:00.000Z");
    expect(ops.index.get(fs.meta.id)!.meta.repeated_at).toBeDefined();
  });
});
