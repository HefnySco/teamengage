import { describe, it, expect } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { validatePack, type Pack } from "../src/core/pack/load.js";
import { dueSpawn, spawnSkipDates } from "../src/core/state/machine.js";
import { ItemMeta } from "../src/core/model/item.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0460 — recurrence: a type declaring `spawns` fires once per cadence.
 * The fixture pack is the shipped teamengage pack (it carries the schedule
 * type); the workspace is standard mode, items written straight into
 * .teamengage/items.
 */

const PACK_PATH = join(process.cwd(), "src", "packs", "teamengage", "pack.yaml");
const T0 = "2026-11-29T00:00:00.000Z";
const FIRE = "2026-11-30T02:00:00.000Z"; // first fire, 24h cadence
const DAY = 86_400_000;

type RawPack = Record<string, unknown>;

function rawPack(): RawPack {
  return YAML.parse(readFileSync(PACK_PATH, "utf8")) as RawPack;
}

function scheduleFrontmatter(overrides: Record<string, unknown> = {}): string {
  const fm: Record<string, unknown> = {
    id: "WS-0001",
    type: "schedule",
    title: "nightly validation",
    status: "ready",
    version: 1,
    created: T0,
    updated: T0,
    next_fire: FIRE,
    cadence: "24h",
    template: {
      type: "task",
      title: "run the nightly validation",
      summary: "validate the workspace",
      domains: ["teamengage"],
      acceptance: ["the validation ran"],
      touches: ["src/**"],
    },
    ...overrides,
  };
  return `---\n${YAML.stringify(fm)}---\n\n## Summary\nnightly validation schedule\n`;
}

async function fixtureWorkspace(opts: { frontmatter?: Record<string, unknown>; body?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "te-spawns-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nautonomy: solo\npacks: [timepack]\nresources: {}\n",
  );
  const raw = rawPack();
  (raw as { name: string }).name = "timepack";
  mkdirSync(join(root, "packs", "timepack"), { recursive: true });
  writeFileSync(join(root, "packs", "timepack", "pack.yaml"), YAML.stringify(raw));
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "timepack", "screens"), { recursive: true });
  copyFileSync(
    join(dirname(PACK_PATH), "screens", "plans.js"),
    join(root, "packs", "timepack", "screens", "plans.js"),
  );
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), scheduleFrontmatter(opts.frontmatter));
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  const ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  return { home, plans, clock, store, ops };
}

function scheduleMeta(overrides: Record<string, unknown> = {}): ItemMeta {
  return ItemMeta.parse({
    id: "WS-0001",
    type: "schedule",
    title: "nightly validation",
    status: "ready",
    next_fire: FIRE,
    cadence: "24h",
    template: { type: "task", title: "run the nightly validation", domains: ["teamengage"] },
    ...overrides,
  });
}

function fixturePack(): Pack {
  const raw = rawPack();
  (raw as { name: string }).name = "timepack";
  return validatePack(raw, PACK_PATH);
}

describe("validatePack spawns rules (TE-0460)", () => {
  const scheduleSpec = (raw: RawPack) =>
    (raw.types as Array<Record<string, unknown>>).find((t) => t.id === "schedule")!;

  it("the shipped pack carries the schedule type and it validates", () => {
    const pack = fixturePack();
    const spec = pack.types.find((t) => t.id === "schedule")!;
    expect(spec.spawns).toEqual({ on: "fire", template: "template", memory: "last_spawn_at" });
    expect(spec.claimable).toBe(false);
  });

  it("refuses a spawns flag no date field drives", () => {
    const raw = rawPack();
    scheduleSpec(raw).spawns = { on: "sparkle", template: "template", memory: "last_spawn_at" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/no date field drives that flag/);
  });

  it("refuses a memory field that is not a date", () => {
    const raw = rawPack();
    scheduleSpec(raw).spawns = { on: "fire", template: "template", memory: "cadence" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/must be a date/);
  });

  it("refuses a template field that is not an object", () => {
    const raw = rawPack();
    scheduleSpec(raw).spawns = { on: "fire", template: "cadence", memory: "last_spawn_at" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/must be an object/);
  });

  it("refuses a recur field reference naming no string field", () => {
    const raw = rawPack();
    const nf = (raw.node_fields as Record<string, Record<string, unknown>>).next_fire;
    (nf.drives as Record<string, unknown>).recur = { field: "missing" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/not in the pack fields map/);
  });
});

describe("the spawn probe (TE-0460)", () => {
  it("no spawn before the first fire; due at the fire date", () => {
    const pack = fixturePack();
    const clock = new FakeClock(T0);
    expect(dueSpawn(scheduleMeta(), { now: clock.iso() }, pack)).toBeUndefined();
    clock.set(FIRE);
    const due = dueSpawn(scheduleMeta(), { now: clock.iso() }, pack);
    expect(due).toBeDefined();
    expect(due?.memoryField).toBe("last_spawn_at");
    expect(due?.triggerMs).toBe(Date.parse(FIRE));
  });

  it("the memory witness suppresses a second spawn for the same occurrence", () => {
    const pack = fixturePack();
    const clock = new FakeClock(Date.parse(FIRE) + 1000);
    const spawned = scheduleMeta({ last_spawn_at: new Date(Date.parse(FIRE) + 500).toISOString() });
    expect(dueSpawn(spawned, { now: clock.iso() }, pack)).toBeUndefined();
  });

  it("a clock jump over three cadences yields exactly one trigger", () => {
    const pack = fixturePack();
    const clock = new FakeClock(Date.parse(FIRE) + 3 * DAY + 1000);
    const due = dueSpawn(scheduleMeta(), { now: clock.iso() }, pack);
    expect(due).toBeDefined();
    // the live occurrence is the latest one — not the first missed one
    expect(due?.triggerMs).toBe(Date.parse(FIRE) + 3 * DAY);
  });

  it("spawnSkipDates moves the seed forward in whole periods, phase preserved", () => {
    const pack = fixturePack();
    const now = Date.parse(FIRE) + 2.5 * DAY;
    const skip = spawnSkipDates(scheduleMeta(), { now: new Date(now).toISOString() }, pack);
    expect(skip).toBeDefined();
    const moved = Date.parse(skip!.next_fire);
    expect(moved).toBeGreaterThan(now);
    expect((moved - Date.parse(FIRE)) % DAY).toBe(0);
  });
});

describe("the workspace spawn sweep (TE-0460)", () => {
  it("spawns one item per cadence and never two for the same occurrence", async () => {
    const fx = await fixtureWorkspace();
    try {
      // before the fire: nothing
      expect(await fx.ops.autoSpawns()).toEqual([]);
      // at the fire date: exactly one item
      fx.clock.set(Date.parse(FIRE) + 1000);
      const first = await fx.ops.autoSpawns();
      expect(first).toHaveLength(1);
      // a second sweep of the same occurrence spawns nothing — the witness holds
      expect(await fx.ops.autoSpawns()).toEqual([]);
      fx.clock.advance(3600_000);
      expect(await fx.ops.autoSpawns()).toEqual([]);
      // the next cadence spawns the next item
      fx.clock.set(Date.parse(FIRE) + DAY + 1000);
      const second = await fx.ops.autoSpawns();
      expect(second).toHaveLength(1);
      expect(second[0]).not.toBe(first[0]);
      const sched = fx.ops.index.get("WS-0001")!;
      expect(sched.meta.last_spawn_at).toBeDefined();
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("a clock jump over three missed cadences spawns exactly one item, not three", async () => {
    const fx = await fixtureWorkspace();
    try {
      fx.clock.set(Date.parse(FIRE) + 3 * DAY + 1000);
      const spawned = await fx.ops.autoSpawns();
      expect(spawned).toHaveLength(1);
      expect(await fx.ops.autoSpawns()).toEqual([]);
      const tasks = [...fx.ops.index.items.values()].filter((i) => i.meta.type === "task");
      expect(tasks).toHaveLength(1);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("the spawned item carries the template fields and references the schedule in relates", async () => {
    const fx = await fixtureWorkspace();
    try {
      fx.clock.set(Date.parse(FIRE) + 1000);
      const [id] = await fx.ops.autoSpawns();
      const it = fx.ops.index.get(id)!;
      expect(it.meta.type).toBe("task");
      expect(it.meta.title).toBe("run the nightly validation");
      expect(it.meta.domains).toEqual(["teamengage"]);
      expect(it.meta.relates).toContain("WS-0001");
      const summary = it.sections.find((s) => s.heading.toLowerCase() === "summary")?.body ?? "";
      expect(summary).toContain("validate the workspace");
      const acceptance = it.sections.find((s) => s.heading.toLowerCase() === "acceptance")?.body ?? "";
      expect(acceptance).toContain("the validation ran");
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("a second cadence spawns even while the first run is still open — the relates chain names it", async () => {
    const fx = await fixtureWorkspace();
    try {
      fx.clock.set(Date.parse(FIRE) + 1000);
      await fx.ops.autoSpawns();
      fx.clock.set(Date.parse(FIRE) + DAY + 1000);
      const second = await fx.ops.autoSpawns();
      expect(second).toHaveLength(1);
      const tasks = [...fx.ops.index.items.values()].filter((i) => i.meta.type === "task");
      expect(tasks).toHaveLength(2);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("maturity draft lands a draft; maturity ready lands an approved item", async () => {
    const fx = await fixtureWorkspace();
    try {
      fx.clock.set(Date.parse(FIRE) + 1000);
      const [draftId] = await fx.ops.autoSpawns();
      expect(fx.ops.index.get(draftId)!.meta.status).toBe("draft");
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
    const fx2 = await fixtureWorkspace({
      frontmatter: {
        template: {
          type: "task",
          title: "run the nightly validation",
          domains: ["teamengage"],
          maturity: "ready",
        },
      },
    });
    try {
      fx2.clock.set(Date.parse(FIRE) + 1000);
      const [readyId] = await fx2.ops.autoSpawns();
      expect(fx2.ops.index.get(readyId)!.meta.status).toBe("ready");
    } finally {
      rmSync(fx2.home, { recursive: true, force: true });
    }
  });

  it("a paused schedule spawns nothing and resuming does not back-fill the gap", async () => {
    const fx = await fixtureWorkspace();
    try {
      // pause before the first fire
      const sched = fx.ops.index.get("WS-0001")!;
      await fx.store.perform("WS-0001", sched.meta.version, { kind: "human", session: "human", machine: "test" }, { type: "hold" });
      expect(fx.ops.index.get("WS-0001")!.meta.status).toBe("hold");
      // the clock jumps over two cadences while paused; sweeps run but spawn nothing
      fx.clock.set(Date.parse(FIRE) + 2 * DAY + 1000);
      expect(await fx.ops.autoSpawns()).toEqual([]);
      expect([...fx.ops.index.items.values()].filter((i) => i.meta.type === "task")).toHaveLength(0);
      // resume — no back-fill for the paused gap
      const held = fx.ops.index.get("WS-0001")!;
      await fx.store.perform("WS-0001", held.meta.version, { kind: "human", session: "human", machine: "test" }, { type: "unhold" });
      expect(await fx.ops.autoSpawns()).toEqual([]);
      expect([...fx.ops.index.items.values()].filter((i) => i.meta.type === "task")).toHaveLength(0);
      // the next fresh cadence fires normally
      const nf = Date.parse(String(fx.ops.index.get("WS-0001")!.meta.next_fire));
      fx.clock.set(nf + 1000);
      const spawned = await fx.ops.autoSpawns();
      expect(spawned).toHaveLength(1);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("a malformed template spawns nothing and surfaces as a finding", async () => {
    const fx = await fixtureWorkspace({
      frontmatter: { template: { type: "task", domains: ["teamengage"] } }, // no title
    });
    try {
      fx.clock.set(Date.parse(FIRE) + 1000);
      expect(await fx.ops.autoSpawns()).toEqual([]);
      expect([...fx.ops.index.items.values()].filter((i) => i.meta.type === "task")).toHaveLength(0);
      const findings = fx.ops.spawnTemplateFindings();
      expect(findings.length).toBeGreaterThan(0);
      expect(findings[0].item).toBe("WS-0001");
      expect(findings[0].message).toMatch(/title/);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("a schedule created through propose carries its fields — the same validation the daemon path uses", async () => {
    const fx = await fixtureWorkspace();
    try {
      // remove the fixture schedule, then create one through propose like
      // te schedule new does — fields land on the node
      const res = await fx.ops.propose(
        [
          {
            type: "schedule",
            title: "weekly release check",
            domains: ["teamengage"],
            fields: {
              next_fire: FIRE,
              cadence: "7d",
              template: { type: "task", title: "run the release check", domains: ["teamengage"] },
            },
          },
        ],
        "human",
      );
      const id = res.ids[0];
      const it = fx.ops.index.get(id)!;
      expect(it.meta.type).toBe("schedule");
      expect(String(it.meta.next_fire)).toContain("2026-11-30");
      expect(it.meta.cadence).toBe("7d");
      expect((it.meta.template as Record<string, unknown>).title).toBe("run the release check");
      // and the sweep fires it — creation through propose is the live path
      fx.clock.set(Date.parse(FIRE) + 1000);
      const spawned = await fx.ops.autoSpawns();
      expect(spawned.length).toBeGreaterThan(0);
      // an unknown or kernel-owned field key is refused
      await expect(
        fx.ops.propose(
          [{ type: "schedule", title: "bad", domains: ["teamengage"], fields: { sparkle: 1 } }],
          "human",
        ),
      ).rejects.toThrow(/not a pack-owned node field/);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("the daemon actor is recorded on the spawned item's creation", async () => {
    const fx = await fixtureWorkspace();
    try {
      fx.clock.set(Date.parse(FIRE) + 1000);
      const [id] = await fx.ops.autoSpawns();
      expect(fx.ops.index.get(id)).toBeDefined();
      // creation writes no event (propose never does) — the actor is on the
      // plans-repo commit, same as every propose
      const log = execFileSync("git", ["log", "--format=%s"], { cwd: fx.plans, encoding: "utf8" });
      expect(log).toContain(`te: propose ${id} by daemon`);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });
});
