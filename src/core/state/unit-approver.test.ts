import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IndexedItem } from "../index/index.js";
import type { ItemMeta, Status } from "../model/item.js";
import { ForbiddenError } from "../model/errors.js";
import { loadPack, type Pack } from "../pack/load.js";
import { availableActions, transition, type Actor, type TransitionCtx } from "./machine.js";

/**
 * TE-0541 / SV5 — approval by the accountable unit. A transition row
 * `by: unit_approver` with `unit: <relation id>` resolves the node's
 * effective value on that relation (own refs, or the inherited set an
 * `inherits_down` relation computes — SV3) to org units; each unit's
 * `approvers` field lists the persons allowed to approve. The human picks
 * one (`as`); a person not listed is refused with the allowed approvers
 * named; a node with no effective unit falls back to plain human approval.
 */

const NOW = "2026-12-04T12:00:00Z";
const human: Actor = { kind: "human", session: "human", machine: "desktop" };
const agent: Actor = { kind: "agent", session: "devin@desktop#a1f3", machine: "desktop" };

const PACK_YAML = `name: alpha
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: drafted, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [drafted], agent: [open, active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: goal, claimable: false, keys: [id]}
  - {id: org_unit, claimable: false, keys: [id]}
  - {id: person, claimable: false, keys: [id]}
relations:
  - id: part_of
    field: parent
    to: [goal, org_unit]
    child: container
    acyclic: true
  - id: accountable_unit
    field: unit
    to: [org_unit]
    effect: none
    inherits_down: part_of
transitions:
  - {action: propose, from: [drafted], by: any}
  - {
      action: approve_plan,
      from: [drafted],
      to: open,
      by: unit_approver,
      unit: accountable_unit,
      types: [goal],
      ui: {label: "approve", prompt: {title: "approve as", field: "as"}},
    }
fields:
  id: {kind: string}
  type: {kind: enum, values_ref: types}
  title: {kind: string, optional: true}
  status: {kind: enum, values_ref: statuses, default: drafted}
  version: {kind: int, optional: true}
  parent: {kind: ref, optional: true}
  unit: {kind: ref, optional: true}
  approvers: {kind: array, items: string, optional: true}
`;

let pack: Pack;
{
  const dir = mkdtempSync(join(tmpdir(), "te-sv5-pack-"));
  const p = join(dir, "pack.yaml");
  writeFileSync(p, PACK_YAML);
  pack = loadPack(p, "alpha");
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

const BRANCH_A = node({ id: "OU-0001", type: "org_unit", title: "branch a", approvers: ["P-0001", "P-0002"] });
const BRANCH_B = node({ id: "OU-0002", type: "org_unit", title: "branch b", approvers: ["P-0003"] });

function goalMeta(fields: Record<string, unknown> = {}): ItemMeta {
  return {
    id: "GL-0100",
    type: "goal",
    title: "g",
    status: "drafted" as Status,
    ...fields,
  } as ItemMeta;
}

function scopeFor(goal: ItemMeta, nodes: IndexedItem[] = [BRANCH_A, BRANCH_B]) {
  const all = [node(goal as unknown as Record<string, unknown>), ...nodes];
  return {
    pack,
    inherited: [],
    nodes: new Map(all.map((n) => [n.meta.id, n])),
  };
}

const ctx = (goal: ItemMeta, nodes?: IndexedItem[]): TransitionCtx => ({
  now: NOW,
  phaseScope: scopeFor(goal, nodes),
});

describe("unit_approver gate", () => {
  it("approves a goal of the branch as a listed person — the log and event name them", () => {
    const meta = goalMeta({ unit: "OU-0001" });
    const r = transition(meta, { type: "approve_plan", as: "P-0001" }, human, ctx(meta), pack);
    expect(r.meta.status).toBe("open");
    expect(r.log.some((l) => l.includes("approved plan as P-0001"))).toBe(true);
    expect(r.events.at(-1)?.data?.approved_by).toBe("P-0001");
    expect(r.events.at(-1)?.actor).toBe("human");
  });

  it("refuses a person of another branch, naming the allowed approvers", () => {
    const meta = goalMeta({ unit: "OU-0001" });
    expect(() =>
      transition(meta, { type: "approve_plan", as: "P-0003" }, human, ctx(meta), pack),
    ).toThrow(ForbiddenError);
    try {
      transition(meta, { type: "approve_plan", as: "P-0003" }, human, ctx(meta), pack);
    } catch (e) {
      expect((e as Error).message).toContain("P-0003");
      expect((e as Error).message).toContain("P-0001");
      expect((e as Error).message).toContain("P-0002");
    }
  });

  it("refuses an approval that names no person, listing the approvers", () => {
    const meta = goalMeta({ unit: "OU-0001" });
    expect(() => transition(meta, { type: "approve_plan" }, human, ctx(meta), pack)).toThrow(
      /needs --as <person>.*P-0001/,
    );
  });

  it("matches the person case-insensitively and records the stored spelling", () => {
    const meta = goalMeta({ unit: "OU-0001" });
    const r = transition(meta, { type: "approve_plan", as: "p-0002" }, human, ctx(meta), pack);
    expect(r.events.at(-1)?.data?.approved_by).toBe("P-0002");
  });

  it("a goal with no effective unit falls back to the plain human approval", () => {
    const meta = goalMeta();
    const r = transition(meta, { type: "approve_plan" }, human, ctx(meta), pack);
    expect(r.meta.status).toBe("open");
    expect(r.log.some((l) => l.includes("approved plan") && !l.includes(" as "))).toBe(true);
    expect(r.events.at(-1)?.data?.approved_by).toBeUndefined();
  });

  it("an inherited unit approves too — the effective value, not only own refs", () => {
    const meta = goalMeta();
    const goalNode = node(
      { id: "GL-0100", type: "goal", title: "g", status: "drafted" },
      {
        effective_values: {
          accountable_unit: { refs: ["OU-0002"], origin: { kind: "inherited", from: "OU-0001" } },
        },
      },
    );
    const scope = {
      pack,
      inherited: [],
      nodes: new Map([goalNode, BRANCH_A, BRANCH_B].map((n) => [n.meta.id, n])),
    };
    const r = transition(meta, { type: "approve_plan", as: "P-0003" }, human, { now: NOW, phaseScope: scope }, pack);
    expect(r.meta.status).toBe("open");
    expect(r.events.at(-1)?.data?.approved_by).toBe("P-0003");
    // branch A's people cannot approve through branch B's unit
    expect(() =>
      transition(meta, { type: "approve_plan", as: "P-0001" }, human, { now: NOW, phaseScope: scope }, pack),
    ).toThrow(/not an approver/);
  });

  it("an agent can never approve — the gate is human-only", () => {
    const meta = goalMeta({ unit: "OU-0001" });
    expect(() =>
      transition(meta, { type: "approve_plan", as: "P-0001" }, agent, ctx(meta), pack),
    ).toThrow(/human-only/);
  });
});

describe("unit_approver in availableActions", () => {
  it("the approve probe stands for a real approver but `as` never prefills params (TE-0555)", () => {
    const meta = goalMeta({ unit: "OU-0001" });
    const acts = availableActions(meta, human, ctx(meta), pack);
    const approve = acts.find((a) => a.action === "approve_plan");
    expect(approve?.ok).toBe(true);
    // the probed call carries the stand-in approver; params — what a
    // variant merges into the fire body — never does, and the pack's ui
    // hint makes the bar ask the human for the person
    expect(approve?.call).toMatchObject({ type: "approve_plan", as: "P-0001" });
    expect(approve?.params?.as).toBeUndefined();
    expect(approve?.ui?.[0]?.prompt).toMatchObject({ field: "as" });
  });

  it("a goal with no unit probes approve with no `as`", () => {
    const meta = goalMeta();
    const acts = availableActions(meta, human, ctx(meta), pack);
    const approve = acts.find((a) => a.action === "approve_plan");
    expect(approve?.ok).toBe(true);
    expect(approve?.call).toEqual({ type: "approve_plan" });
    expect(approve?.params?.as).toBeUndefined();
  });
});

describe("pack validation", () => {
  const load = (yaml: string) => {
    const dir = mkdtempSync(join(tmpdir(), "te-sv5-bad-"));
    const p = join(dir, "pack.yaml");
    writeFileSync(p, yaml);
    return loadPack(p, "alpha");
  };
  const base = (transitionLine: string) =>
    PACK_YAML.replace(
      /- \{\n {6}action: approve_plan,[\s\S]*?\n {4}\}/,
      transitionLine,
    );

  it("by: unit_approver without unit is refused", () => {
    expect(() =>
      load(
        base(`- {action: approve_plan, from: [drafted], to: open, by: unit_approver, types: [goal]}`),
      ),
    ).toThrow(/names no unit relation/);
  });

  it("unit on another gate is refused", () => {
    expect(() =>
      load(
        base(`- {action: approve_plan, from: [drafted], to: open, by: human, unit: accountable_unit, types: [goal]}`),
      ),
    ).toThrow(/belongs to by: unit_approver/);
  });

  it("unit naming no relation is refused", () => {
    expect(() =>
      load(
        base(`- {action: approve_plan, from: [drafted], to: open, by: unit_approver, unit: nowhere, types: [goal]}`),
      ),
    ).toThrow(/no such relation/);
  });

  it("a unit_approver row with no ui draws no button — loads (TE-0555)", () => {
    expect(() =>
      load(
        base(`- {action: approve_plan, from: [drafted], to: open, by: unit_approver, unit: accountable_unit, types: [goal]}`),
      ),
    ).not.toThrow();
  });

  it("a unit_approver ui hint that does not prompt field as is refused", () => {
    for (const ui of [
      `{label: "approve", prompt: "who"}`,
      `{label: "approve"}`,
      `{label: "approve", prompt: {title: "who", field: "note"}}`,
    ]) {
      expect(() =>
        load(
          base(`- {action: approve_plan, from: [drafted], to: open, by: unit_approver, unit: accountable_unit, types: [goal], ui: ${ui}}`),
        ),
      ).toThrow(/field 'as'/);
    }
  });

  it("every firable unit_approver hint must prompt as — a refused hint is exempt", () => {
    expect(() =>
      load(
        base(`- {action: approve_plan, from: [drafted], to: open, by: unit_approver, unit: accountable_unit, types: [goal], ui: [{prompt: {title: "as", field: "as"}}, {label: "plain"}]}`),
      ),
    ).toThrow(/field 'as'/);
    expect(() =>
      load(
        base(`- {action: approve_plan, from: [drafted], to: open, by: unit_approver, unit: accountable_unit, types: [goal], ui: [{prompt: {title: "as", field: "as"}}, {refused: true, label: "why"}]}`),
      ),
    ).not.toThrow();
  });
});
