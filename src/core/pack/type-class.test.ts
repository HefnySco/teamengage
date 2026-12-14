import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  loadPack,
  resolvePackPath,
  typeClass,
  typeSpec,
  type Pack,
} from "./load.js";
import { transition, type Actor, type TransitionCtx } from "../state/machine.js";
import { ClaimRefusedError, InvalidTransitionError } from "../model/errors.js";
import type { ItemMeta } from "../model/item.js";
import type { Claim } from "../model/claim.js";

/**
 * TE-0537 / SV1 — the type class: entity, container, work, record. A pack
 * declares `class:` on a type or derives it from the flags at load —
 * container → container, claimable → work, reusable → entity,
 * source → record, anything else → entity. Entity and container types
 * refuse claim and dispatch_push in the state machine.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const NOW = "2026-10-08T12:00:00Z";

const agent: Actor = { kind: "agent", session: "devin@desktop#a1f3", machine: "desktop" };
const human: Actor = { kind: "human", session: "human", machine: "desktop" };
const ctx = (c: Partial<TransitionCtx> = {}): TransitionCtx => ({ now: NOW, ...c });

function claimOf(): Claim {
  return {
    item: "A-0001",
    holder: agent.session,
    actor: "agent",
    machine: "desktop",
    targets: [],
    claimed_at: NOW,
    last_seen: NOW,
  };
}

/** ItemMeta.parse binds type/status to the shipped pack — a fixture pack's
 *  own vocabulary rides a plain object instead. */
function meta(type: string, status: string): ItemMeta {
  return { id: "A-0001", type, title: "t", status } as unknown as ItemMeta;
}

const FIXTURE_YAML = `name: alpha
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
  - {id: asset, class: entity}
  - {id: folder, class: container}
  - {id: job, class: work}
  - {id: doc, source: true}
  - {id: gear, claimable: true}
  - {id: misc}
transitions:
  - {action: open, from: [draft], to: open, by: any}
  - {action: claim, from: [open], to: active, by: agent_or_human, types: [asset, folder, job, gear]}
  - {action: dispatch_push, from: non_terminal, by: human_or_daemon}
fields:
  title: {kind: string}
`;

const roots: string[] = [];
function loadFixture(): Pack {
  const dir = mkdtempSync(join(tmpdir(), "te-class-pack-"));
  roots.push(dir);
  const p = join(dir, "pack.yaml");
  writeFileSync(p, FIXTURE_YAML);
  return loadPack(p, "alpha");
}
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

describe("type class in the pack (TE-0537 / SV1)", () => {
  it("a declared class: entity type loads, and claim on its node is refused with a clear reason", () => {
    const pack = loadFixture();
    expect(typeSpec(pack, "asset")?.class).toBe("entity");
    expect(() =>
      transition(meta("asset", "open"), { type: "claim", claim: claimOf() }, agent, ctx(), pack),
    ).toThrowError(ClaimRefusedError);
    expect(() =>
      transition(meta("asset", "open"), { type: "claim", claim: claimOf() }, agent, ctx(), pack),
    ).toThrowError(/class 'entity'/);
  });

  it("a declared class: container type refuses claim and dispatch_push too", () => {
    const pack = loadFixture();
    expect(typeSpec(pack, "folder")?.class).toBe("container");
    expect(() =>
      transition(meta("folder", "open"), { type: "claim", claim: claimOf() }, agent, ctx(), pack),
    ).toThrowError(/class 'container'/);
    expect(() =>
      transition(meta("folder", "open"), { type: "dispatch_push" }, human, ctx(), pack),
    ).toThrowError(InvalidTransitionError);
    expect(() =>
      transition(meta("folder", "open"), { type: "dispatch_push" }, human, ctx(), pack),
    ).toThrowError(/dispatch_push/);
  });

  it("entity and container types refuse dispatch_push; work types take it", () => {
    const pack = loadFixture();
    expect(() =>
      transition(meta("asset", "open"), { type: "dispatch_push" }, human, ctx(), pack),
    ).toThrowError(/class 'entity'/);
    const pushed = transition(meta("job", "open"), { type: "dispatch_push" }, human, ctx(), pack);
    expect(pushed.meta.dispatch_push?.by).toBe("human");
  });

  it("work-class types still claim; flags derive the class when none is declared", () => {
    const pack = loadFixture();
    const claimed = transition(meta("job", "open"), { type: "claim", claim: claimOf() }, agent, ctx(), pack);
    expect(claimed.meta.status).toBe("active");
    // gear declares claimable but no class — the flags derive work
    const derived = transition(meta("gear", "open"), { type: "claim", claim: claimOf() }, agent, ctx(), pack);
    expect(derived.meta.status).toBe("active");
    expect(typeClass(pack, "gear")).toBe("work");
    expect(typeClass(pack, "doc")).toBe("record");
    expect(typeClass(pack, "misc")).toBe("entity");
  });
});

describe("derived classes match the old flags (TE-0537 / SV1)", () => {
  const packs: Array<[string, Pack]> = [
    ["teamengage", loadPack()],
    ["ops", loadPack(resolvePackPath("ops"))],
    ["apps", loadPack(resolvePackPath("apps"))],
    ["pmo", loadPack(join(ROOT, "demos", "pmo", "packs", "pmo", "pack.yaml"))],
    ["strategy", loadPack(join(ROOT, "demos", "strategy", "packs", "strategy", "pack.yaml"))],
  ];

  const EXPECTED: Record<string, Record<string, string>> = {
    teamengage: {
      epic: "container",
      task: "work",
      bug: "work",
      wish: "work",
      spike: "work",
      review: "work",
      idea: "record",
      discussion: "record",
      feature: "entity",
      resource: "entity",
      rule: "entity",
      schedule: "entity",
      skill: "record",
    },
    ops: {
      playbook: "entity",
      job: "entity",
      step: "entity",
      machine: "entity",
      target: "entity",
      env: "entity",
      unit: "entity",
    },
    apps: { app: "entity", guideline: "entity" },
    pmo: {
      asset: "entity",
      site: "entity",
      project: "work",
      task: "work",
      runbook: "entity",
      environment: "entity",
      guideline: "entity",
      checkup: "entity",
    },
    strategy: {
      cycle: "container",
      pillar: "container",
      strategic_goal: "container",
      goal: "container",
      kpi: "container",
      initiative: "work",
      checkin: "work",
      org_unit: "entity",
      person: "entity",
      guideline: "entity",
    },
  };

  for (const [name, pack] of packs) {
    it(`${name}: every type resolves to the class its flags imply`, () => {
      for (const t of pack.types) {
        expect(typeSpec(pack, t.id)?.class, `${name}:${t.id}`).toBe(EXPECTED[name][t.id]);
        expect(typeClass(pack, t.id), `${name}:${t.id}`).toBe(EXPECTED[name][t.id]);
      }
      // the table covers every declared type — a new type fails here
      expect(Object.keys(EXPECTED[name]).sort()).toEqual(pack.types.map((t) => t.id).sort());
    });
  }
});
