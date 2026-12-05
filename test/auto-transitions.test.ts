import { describe, it, expect } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { validatePack, type Pack } from "../src/core/pack/load.js";
import { dueAutoTransition, type Actor } from "../src/core/state/machine.js";
import { ItemMeta } from "../src/core/model/item.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { readAllEvents } from "../src/core/events/log.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0456 — automatic daemon transitions: the pack marks a daemon row
 * `auto: true`; the sweep performs the first row whose `when` clauses hold
 * on the Clock. The fixture pack is the shipped teamengage lifecycle plus
 * one date field and one automatic unhold row.
 */

const PACK_PATH = join(process.cwd(), "src", "packs", "teamengage", "pack.yaml");
const T0 = "2026-11-29T00:00:00.000Z";
const DUE = "2026-11-29T02:00:00.000Z";
const daemon: Actor = { kind: "daemon", session: "daemon", machine: "test" };

type RawPack = Record<string, unknown> & {
  transitions: Array<Record<string, unknown>>;
  fields: Record<string, unknown>;
};

function rawPack(): RawPack {
  return YAML.parse(readFileSync(PACK_PATH, "utf8")) as RawPack;
}

function fixtureRaw(): RawPack {
  const raw = rawPack();
  if (!raw.fields.ready_at && !(raw.node_fields as Record<string, unknown> | undefined)?.ready_at) {
    raw.fields.ready_at = {
      kind: "date",
      optional: true,
      drives: { flags: { due: "0d" } },
    };
  }
  const hasAutoUnhold = raw.transitions.some(
    (t) => t.action === "unhold" && t.auto === true && (t.when as string[] | undefined)?.includes("due"),
  );
  if (!hasAutoUnhold) {
    const unholdAt = raw.transitions.findIndex((t) => t.action === "unhold");
    raw.transitions.splice(unholdAt, 0, {
      action: "unhold",
      from: ["hold"],
      to: "ready",
      by: "daemon",
      when: ["due"],
      auto: true,
    });
  }
  return raw;
}

function fixturePack(): Pack {
  return validatePack(fixtureRaw(), PACK_PATH);
}

function heldItem(): ItemMeta {
  return ItemMeta.parse({
    id: "GL-0001",
    type: "task",
    title: "delayed",
    status: "hold",
    ready_at: DUE,
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function fixtureWorkspace(opts: { secondDueRow?: boolean; noAuto?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "te-auto-transitions-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [timepack]\nresources: {}\n",
  );
  const raw = fixtureRaw();
  raw.name = "timepack";
  if (opts.noAuto) {
    for (const row of raw.transitions) delete row.auto;
  } else if (opts.secondDueRow) {
    const unholdAt = raw.transitions.findIndex((t) => t.auto === true);
    raw.transitions.splice(unholdAt + 1, 0, {
      action: "complete",
      from: ["hold"],
      to: "done",
      by: "daemon",
      when: ["due"],
      auto: true,
    });
  }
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
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    `---\nid: WS-0001\ntype: task\ntitle: delayed\nstatus: hold\nversion: 1\nready_at: ${DUE}\n---\n\n## Summary\nx\n`,
  );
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

describe("validatePack auto rules (TE-0456)", () => {
  it("refuses auto on a by: agent transition", () => {
    const raw = fixtureRaw();
    const row = raw.transitions.find((t) => t.auto === true)!;
    row.by = "agent";
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/auto transitions need by: daemon/);
  });

  it("refuses auto on a by: human transition", () => {
    const raw = fixtureRaw();
    const row = raw.transitions.find((t) => t.auto === true)!;
    row.by = "human";
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/auto transitions need by: daemon/);
  });

  it("refuses auto without a when clause", () => {
    const raw = fixtureRaw();
    const row = raw.transitions.find((t) => t.auto === true)!;
    delete row.when;
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/auto without a when clause/);
  });
});

describe("the automatic-transition probe (TE-0456)", () => {
  it("a date-flag row fires when the Clock crosses the date, and not before", () => {
    const pack = fixturePack();
    const clock = new FakeClock(T0);
    const meta = heldItem();

    expect(dueAutoTransition(meta, daemon, { now: clock.iso() }, pack)).toBeUndefined();

    clock.set("2026-11-29T02:00:00.001Z");
    const hit = dueAutoTransition(meta, daemon, { now: clock.iso() }, pack);
    expect(hit?.action.type).toBe("unhold");
    expect(hit?.result.meta.status).toBe("ready");
    expect(hit?.result.events[0]?.actor).toBe("daemon");
    expect(hit?.result.events[0]?.action).toBe("unhold");
    expect(hit?.result.log.join("\n")).toContain("daemon resumed");
  });

  it("returns only the first of two due automatic rows", () => {
    const raw = fixtureRaw();
    const unholdAt = raw.transitions.findIndex((t) => t.auto === true);
    raw.transitions.splice(unholdAt + 1, 0, {
      action: "complete",
      from: ["hold"],
      to: "done",
      by: "daemon",
      when: ["due"],
      auto: true,
    });
    const pack = validatePack(raw, PACK_PATH);
    const clock = new FakeClock("2026-11-29T02:00:00.001Z");

    const hit = dueAutoTransition(heldItem(), daemon, { now: clock.iso() }, pack);
    expect(hit?.action.type).toBe("unhold");
    expect(hit?.result.events).toHaveLength(1);
  });
});

describe("the workspace sweep (TE-0456)", () => {
  it("moves a held item only after the FakeClock crosses ready_at, with daemon on log and event", async () => {
    const fx = await fixtureWorkspace();
    try {
      expect(fx.ops.autoTransitionsDue()).toEqual([]);
      expect(await fx.ops.autoTransitions()).toEqual([]);

      fx.clock.set("2026-11-29T02:00:00.001Z");
      expect(fx.ops.autoTransitionsDue().map((d) => d.id)).toEqual(["WS-0001"]);
      expect(await fx.ops.autoTransitions()).toEqual(["WS-0001"]);

      const it = fx.ops.index.get("WS-0001")!;
      expect(it.meta.status).toBe("ready");
      const log = it.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
      expect(log).toContain("daemon resumed");
      const events = await readAllEvents(join(fx.plans, "events"));
      const ev = events.events.find((e) => e.item === "WS-0001" && e.action === "unhold");
      expect(ev?.actor).toBe("daemon");
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("performs at most one automatic transition for an item in one sweep, even when two are due", async () => {
    const fx = await fixtureWorkspace({ secondDueRow: true });
    try {
      fx.clock.set("2026-11-29T02:00:00.001Z");
      expect(fx.ops.autoTransitionsDue()).toHaveLength(1);
      expect(await fx.ops.autoTransitions()).toEqual(["WS-0001"]);
      expect(fx.ops.index.get("WS-0001")!.meta.status).toBe("ready");
      const events = await readAllEvents(join(fx.plans, "events"));
      expect(events.events.filter((e) => e.item === "WS-0001")).toHaveLength(1);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  it("characterization: a workspace whose packs declare no auto transitions writes nothing", async () => {
    const fx = await fixtureWorkspace({ noAuto: true });
    try {
      fx.clock.set("2026-11-29T02:00:00.001Z");
      const beforeHead = git(fx.plans, ["rev-parse", "HEAD"]);
      const beforeStatus = git(fx.plans, ["status", "--porcelain"]);
      expect(fx.ops.autoTransitionsDue()).toEqual([]);
      expect(await fx.ops.autoTransitions()).toEqual([]);
      expect(git(fx.plans, ["rev-parse", "HEAD"])).toBe(beforeHead);
      expect(git(fx.plans, ["status", "--porcelain"])).toBe(beforeStatus);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });
});
